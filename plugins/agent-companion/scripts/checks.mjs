// Check registry for the agent-companion audit runner.
//
// Every check is an independent object with the same shape, so checks can be
// selected, skipped, and chained without the runner knowing anything about
// them:
//
//   { id, title, fixable, run(ctx) -> { status, findings[], data? }, fix?(ctx, prev) }
//
// status is 'ok' | 'warn' | 'fail' | 'skip'. A check that cannot determine its
// answer returns 'skip' with a reason — never 'ok'. Reporting "fine" when you
// actually mean "could not tell" is the exact failure this plugin exists to
// prevent.

import {
  readFileSync, existsSync, readdirSync, mkdirSync, renameSync, copyFileSync, writeFileSync, statSync,
  mkdtempSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execSyncHidden, execFileSyncHidden } from './lib/proc.mjs';

import {
  classifyModel, classifyEffort, isModelAvailable, effortSupported, dataDir, opt, claudeDir,
  referenceEffortSupported, retirement, modelTiers, stateDir,
} from '../hooks/lib/context.mjs';
import {
  memoryRoot, discoverFiles, tokenize, search, loadOrBuildIndex,
} from '../hooks/lib/memory-index.mjs';
import { telemetryCoverage } from './lib/coverage.mjs';
import { projectAgentDrift, driftFindings, driftCounts } from './lib/agent-drift.mjs';
import { scanModelMismatches } from './lib/model-mismatch.mjs';
import { computeCacheTtl, transcriptsRoot as cacheTtlTranscriptsRoot, fmtDelta as cacheTtlFmtDelta, alreadyWriting1hNote } from './lib/cache-ttl.mjs';
import {
  runCacheAdvisor, saveAdvisorSummary, spanPhrase, ignoredWindowLines,
} from './lib/cache-advisor.mjs';
import { status as memoryVaultStatus } from './memory-vault.mjs';

const est = (s) => Math.ceil(s.length / 4);
const DATED_MODEL = /-\d{6,8}$/;

// audit.mjs computes ctx.memoryDir = memoryDirFor(target) UNCONDITIONALLY for
// every run, even `--only spawn-audit` — so this must honour
// AGENT_COMPANION_HOME_OVERRIDE (via claudeDir()) rather than raw homedir(),
// or a test invoking audit.mjs with any --only filter still reads the real
// ~/.claude/projects tree despite the override being set.
export function memoryDirFor(target) {
  const enc = target.replace(/[:\\/]/g, '-');
  const direct = join(claudeDir(), 'projects', enc, 'memory');
  if (existsSync(direct)) return direct;
  const base = join(claudeDir(), 'projects');
  try {
    const leaf = target.split(/[\\/]/).filter(Boolean).pop();
    for (const c of readdirSync(base)) {
      if (leaf && c.endsWith(leaf)) {
        const p = join(base, c, 'memory');
        if (existsSync(p)) return p;
      }
    }
  } catch { /* ignore */ }
  return null;
}

function historicalPrefixes() {
  return opt('memory_archive_prefixes', 'findings_,bugs,handoff-')
    .split(',').map((s) => s.trim()).filter(Boolean);
}

function frontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^(\w[\w-]*):\s*(.*)$/);
    if (kv) out[kv[1]] = kv[2].trim();
  }
  return out;
}

// The prompt-cache TTL lives NESTED under `experimental` (`experimental: {
// cacheTtl: "1h" }` inline, or a block-style `experimental:` map with an
// indented `cacheTtl:` line below it) — frontmatter() above is a flat,
// single-line parser and does not descend into it. Search the frontmatter
// block text directly instead of hand-rolling a YAML parser for one field.
// Per code.claude.com/docs/en/sub-agents, the only valid values are 5m/1h;
// anything else is ignored by Claude Code, so an unrecognised value here is
// treated the same as absent rather than guessed at.
function cacheTtlFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return null;
  const ttl = m[1].match(/cacheTtl:\s*["']?(5m|1h)["']?/);
  return ttl ? ttl[1] : null;
}

// A ladder rung's own cacheTtl EXPECTATION from config/model-tiers.json's
// `ladder` (e.g. ac-opus-medium/high/xhigh/max carry "1h" as of the
// 2026-09-26 decision; every other rung carries none, meaning the subagent
// 5m default). Data-driven on purpose — see the config's own
// `ladderCacheTtlNote` — so a future rung added or re-tiered there is
// classified correctly here without a matching code change. null for a
// name that is not a ladder agent at all, or that config leaves at 5m.
function ladderCacheTtlExpectation(agentName) {
  try {
    const rung = (modelTiers().ladder || []).find((r) => r && r.agent === agentName);
    return rung && rung.cacheTtl === '1h' ? '1h' : null;
  } catch {
    return null;
  }
}

// --- 1. memory index reachability ---------------------------------------
const memoryIndex = {
  id: 'memory-index',
  title: 'Memory index reachability',
  vendor: 'anthropic',
  fixable: true,
  run(ctx) {
    const dir = ctx.memoryDir;
    if (!dir) return { status: 'skip', findings: ['no memory directory for this target'] };
    const idxPath = join(dir, 'MEMORY.md');
    if (!existsSync(idxPath)) return { status: 'skip', findings: ['no MEMORY.md in memory dir'] };

    const idx = readFileSync(idxPath, 'utf8');
    const hist = historicalPrefixes();
    const files = readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'MEMORY.md');
    // A link is literally "(name.md)". MEMORY.md's own links count, and so do
    // the links inside a topic sub-index: a file in the memory dir named
    // index_*.md that MEMORY.md links to, followed one level deep. A memory
    // linked only from a sub-index is reachable (and --fix never re-links it
    // into MEMORY.md); a sub-index of a sub-index is not followed, and a
    // linked file not named index_*.md is a memory, not an index.
    // Native auto memory also links with "[[name]]" (name.md in the same
    // memory dir, ".md" optional, case-insensitive); that counts as a link too.
    // A [[name]] with no such file reaches nothing (and is not a BROKEN LINK:
    // wiki-style text is not always a memory reference).
    // A "(name.md)" link resolves case-sensitively, as a case-sensitive filesystem (Linux, a cloud session) would: a link whose case
    // differs from the file on disk is BROKEN (existsSync alone says yes on Windows and macOS). Only [[name]] is case-insensitive.
    const onDisk = new Set(readdirSync(dir));
    const present = (n) => (/[\\/]/.test(n) ? existsSync(join(dir, n)) : onDisk.has(n));
    const byLower = new Map([...onDisk].map((f) => [f.toLowerCase(), f]));
    const resolve = (name) => {
      const n = name.replace(/\.md$/i, '') + '.md';
      return byLower.get(n.toLowerCase()) || null;
    };
    const linksIn = (text) => {
      const out = [];
      for (const m of text.matchAll(/\(([^()\r\n]+\.md)\)/g)) out.push({ name: m[1], strict: true });
      for (const m of text.matchAll(/\[\[([^\[\]\r\n|#]+)(?:[|#][^\[\]\r\n]*)?\]\]/g)) {
        const f = resolve(m[1].trim());
        if (f) out.push({ name: f, strict: false });
      }
      return out;
    };
    const directLinks = linksIn(idx);
    const direct = directLinks.map((l) => l.name);
    const reached = new Set(direct);
    const broken = [];
    for (const l of directLinks) if (l.strict && !present(l.name) && !broken.includes(l.name)) broken.push(l.name);
    for (const sub of new Set(direct)) {
      // Only a plain index_*.md file in the memory dir; never follow a path out of it.
      if (!/^index_[^\\/]*\.md$/.test(sub) || !present(sub)) continue;
      let subText;
      try { subText = readFileSync(join(dir, sub), 'utf8'); } catch { continue; }
      for (const l of linksIn(subText)) {
        reached.add(l.name);
        if (l.strict && !present(l.name) && !broken.includes(l.name)) broken.push(l.name);
      }
    }
    const orphans = files.filter((f) => !reached.has(f));
    const ruleOrphans = orphans.filter((f) => !hist.some((p) => f.startsWith(p)));
    const histOrphans = orphans.filter((f) => hist.some((p) => f.startsWith(p)));

    const findings = [];
    for (const f of ruleOrphans) findings.push(`UNREACHABLE RULE: ${f} (on disk, absent from index)`);
    for (const f of broken) {
      const other = byLower.get(f.toLowerCase());
      findings.push(`BROKEN LINK: ${f} (in index, absent from disk${other && other !== f ? `; the file on disk is ${other}, the case differs` : ''})`);
    }
    if (histOrphans.length) findings.push(`${histOrphans.length} historical file(s) unindexed - archivable`);

    return {
      status: (ruleOrphans.length || broken.length) ? 'fail' : (histOrphans.length ? 'warn' : 'ok'),
      findings,
      data: { ruleOrphans, histOrphans, broken, dir, idxPath },
    };
  },
  fix(ctx, prev) {
    const { ruleOrphans, histOrphans, dir, idxPath } = prev.data;
    const done = [];
    if (histOrphans.length) {
      const archive = join(dir, 'archive');
      mkdirSync(archive, { recursive: true });
      for (const f of histOrphans) {
        try { renameSync(join(dir, f), join(archive, f)); done.push(`archived ${f}`); } catch { /* skip */ }
      }
    }
    if (ruleOrphans.length) {
      const idx = readFileSync(idxPath, 'utf8');
      const nl = idx.includes('\r\n') ? '\r\n' : '\n';
      copyFileSync(idxPath, `${idxPath}.bak-audit-${new Date().toISOString().slice(0, 10)}`);
      const lines = ruleOrphans.map((f) => {
        const fm = frontmatter(readFileSync(join(dir, f), 'utf8'));
        const name = fm.name || f.replace(/\.md$/, '');
        // Parens are stripped, never escaped: a truncated description must not
        // be able to emit an unbalanced "(" into the index.
        const flat = String(fm.description || 'no description')
          .replace(/[\r\n]+/g, ' ').replace(/[()]/g, '').trim();
        const hook = flat.length > 100 ? `${flat.slice(0, 97)}...` : flat;
        done.push(`re-linked ${f}`);
        return `- [${name}](${f}) - ${hook}`;
      });
      const block = [
        '',
        '## Recovered by agent-companion audit',
        '',
        'These files were on disk but not linked from this index, so they could never',
        'be recalled. Review the wording and fold them into the sections above.',
        '',
        ...lines,
        '',
      ].join(nl);
      writeFileSync(idxPath, idx.replace(/\s*$/, '') + nl + block);
    }
    return done;
  },
};

// --- 2. instruction budget ----------------------------------------------
const instructionBudget = {
  id: 'instruction-budget',
  title: 'Always-loaded instruction budget',
  vendor: 'anthropic',
  fixable: false,
  run(ctx) {
    const budget = opt('memory_budget_tokens', 3000);
    const cands = [
      ['project CLAUDE.md', join(ctx.target, 'CLAUDE.md')],
      ['global CLAUDE.md', join(claudeDir(), 'CLAUDE.md')],
    ];
    if (ctx.memoryDir) cands.push(['memory index', join(ctx.memoryDir, 'MEMORY.md')]);

    const findings = [];
    for (const [label, file] of cands) {
      if (!existsSync(file)) continue;
      const t = readFileSync(file, 'utf8');
      const tok = est(t);
      const lines = t.split('\n').length;
      if (tok > budget) findings.push(`${label}: ~${tok} tok / ${lines} lines (budget ${budget})`);
      // Anthropic's published guidance applies to CLAUDE.md specifically.
      if (label.includes('CLAUDE.md') && lines > 200) {
        findings.push(`${label}: ${lines} lines exceeds the documented 200-line guidance`);
      }
    }
    return { status: findings.length ? 'warn' : 'ok', findings };
  },
};

// --- 3. agent definitions ------------------------------------------------
const agentDefs = {
  id: 'agent-defs',
  title: 'Sub-agent model/effort routing',
  vendor: 'anthropic',
  fixable: false,
  run(ctx) {
    const dirs = [join(ctx.target, '.claude', 'agents'), join(ctx.target, 'agents')].filter(existsSync);
    if (!dirs.length) return { status: 'skip', findings: ['no agents directory under this target'] };

    const findings = [];
    const roster = [];
    let count = 0;
    for (const d of dirs) {
      for (const f of readdirSync(d).filter((x) => x.endsWith('.md'))) {
        count++;
        const raw = readFileSync(join(d, f), 'utf8');
        const fm = frontmatter(raw);
        const rel = join(basename(d), f);
        const name = fm.name || f.replace(/\.md$/, '');
        const cacheTtl = cacheTtlFrontmatter(raw);
        roster.push({
          name, model: fm.model || '', effort: fm.effort || '', rel, cacheTtl,
          routingType: fm.routingType || '',
        });
        // An omitted model inherits the LEAD's tier - the most expensive
        // default available, and the mechanism behind unexamined premium fan-out.
        if (!fm.model) findings.push(`${rel}: NO model - inherits the lead's tier`);
        // Only ask for an effort where the model actually takes one. A tier with
        // a single mode has nothing to declare, and demanding a value there
        // would push people into writing one that does nothing — which is the
        // very confusion this check exists to remove.
        // CORRECTED (was: "opus falls back to Opus 5.5's medium default").
        // Per Claude Code's sub-agents docs, a definition with no `effort`
        // INHERITS THE ORCHESTRATING SESSION'S effort — not the model's own
        // API default, which is reached only outside any Claude Code
        // session. This is the same inheritance hazard as an unstated
        // MODEL, just on the effort axis, and applies to every
        // effort-taking model, not only opus.
        if (!fm.effort && fm.model && effortSupported(fm.model, 'high').ok) {
          findings.push(`${rel}: no effort set — inherits the orchestrating session's effort rather than any model default`);
        }
        if (fm.model && DATED_MODEL.test(fm.model)) {
          findings.push(`${rel}: dated model id "${fm.model}" - pin by alias instead`);
        }
        if (fm.model && /fable/i.test(fm.model)) {
          findings.push(`${rel}: pinned to FABLE - needs a written warrant or a downgrade`);
        }
        if (fm.effort === 'max') findings.push(`${rel}: effort=max - reserve for frontier work`);

        // Cache-TTL advisory (ADVISORY ONLY — never flips status to 'fail',
        // see the `bad` regex below, which this intentionally does not
        // match). Evidence: ~/.claude/reports/2026-09-23-subagent-cache-ttl.md
        // (30-day measurement, config/model-tiers.json's `cacheTtl` block
        // carries the full figures/citations). The generic ac-* ladder
        // workers are one-shot and excluded from the opus-tier suggestion
        // even when pinned to opus, per that same block — EXCEPT any rung
        // config's `ladder[].cacheTtl` itself calls out (none today: the
        // 2026-09-26 exception for ac-opus-medium/high/xhigh/max was removed
        // 2026-10-03, see ladderCacheTtlExpectation() above, which reads this
        // live rather than hardcoding names so a config change is classified
        // correctly here for free).
        const isLadderWorker = /^ac-/i.test(name);
        const ladderExpectsOneHour = isLadderWorker && ladderCacheTtlExpectation(name) === '1h';
        const modelAlias = fm.model ? classifyModel(fm.model).alias : null;
        const isOpusTier = modelAlias === 'opus';
        const isLongLivedRole = /architect|review|lead/i.test(name) || /architect|review|lead/i.test(fm.description || '');
        if (isOpusTier && isLongLivedRole && !isLadderWorker && !cacheTtl) {
          findings.push(
            `${rel}: opus-tier, long-lived role (architect/reviewer/lead) with no cache TTL set — `
            + 'consider experimental: { cacheTtl: "1h" } (see config/model-tiers.json cacheTtl.evidence; measured Opus 5.5 -12%, Opus 5 -4.7% under 1h)',
          );
        }
        if (cacheTtl === '1h' && (modelAlias === 'haiku' || (isLadderWorker && !ladderExpectsOneHour))) {
          findings.push(
            `${rel}: cacheTtl set to "1h" on a haiku or one-shot ladder definition — likely costs MORE, not less `
            + '(measured Haiku +15.9% under 1h; one-shot workers pay the 2x write rate every spawn and rarely idle past 5 minutes)',
          );
        }
      }
    }
    // Reviewer parity: a reviewer is sized to the writer it gates, never
    // discounted below it. A weaker reviewer catches the errors it would itself
    // have avoided and waves through the ones it would itself have made — which
    // is exactly the novel-error class a stronger writer produces. The saving is
    // taken precisely where the gate was supposed to earn its keep.
    // One source of truth for tiers: the shared, data-driven table. A second
    // hardcoded copy here would drift out of step with the guards, and the two
    // disagreeing is worse than either being wrong alone.
    const tierOf = (m) => classifyModel(m).rank;

    // A model the table does not recognise is worth saying out loud. It is
    // treated as premium so nothing slips through, but silently applying the
    // strict path would hide that the table needs updating.
    for (const a of roster) {
      if (a.model && !classifyModel(a.model).known) {
        findings.push(`${a.rel}: model "${a.model}" is not in the tier table — treated as premium; update config/model-tiers.json`);
      }
    }

    // A model that classifies fine but is not reachable on this account. The
    // spawn fails at runtime and reads as a broken agent rather than a config
    // mistake, so it is worth catching in the roster instead.
    for (const a of roster) {
      if (a.model && !isModelAvailable(a.model)) {
        findings.push(`${a.rel}: pinned to "${a.model}", which is marked unavailable on this account`);
      }
      if (a.effort && !classifyEffort(a.effort).known) {
        findings.push(`${a.rel}: effort "${a.effort}" is not a known level`);
      }
      // Effort availability is per-model. An effort a model does not accept is
      // not "less thinking" — it is a parameter that model ignores, so the
      // definition reads as a deliberate choice that has no effect.
      //
      // A definition pinned to an OLDER full/dated id (e.g. claude-opus-4-6)
      // still matches the current "opus" tier's broad regex, whose effort
      // list (low/medium/high/xhigh/max) is Opus 5.6's, not that older
      // model's — Opus 4.6 has no xhigh. referenceEffortSupported() checks
      // config's `referenceModels` first and returns null when the id
      // matches none, so this falls back to the tier-based check unchanged
      // for every alias and unpinned id.
      if (a.model && a.effort) {
        const sup = referenceEffortSupported(a.model, a.effort) || effortSupported(a.model, a.effort);
        if (!sup.ok) findings.push(`${a.rel}: effort "${a.effort}" on "${a.model}" — ${sup.reason}`);
      }
    }

    const reviewers = roster.filter((a) => /review/i.test(a.name));
    const writers = roster.filter((a) => /architect|builder|writer|implement/i.test(a.name));
    if (reviewers.length && writers.length) {
      const topWriter = writers.reduce((a, b) => (tierOf(b.model) > tierOf(a.model) ? b : a));
      for (const r of reviewers) {
        if (tierOf(r.model) > 0 && tierOf(topWriter.model) > tierOf(r.model)) {
          findings.push(
            `${r.name}: reviewer on "${r.model}" gates ${topWriter.name} on `
            + `"${topWriter.model}" — a reviewer must be at least the tier it reviews`,
          );
        }
        // Effort may exceed the writer's; it must not fall below it. Refutation
        // is a search problem, so a reviewer given LESS thinking than the writer
        // had is being asked to find a needle with a shorter look.
        const rE = classifyEffort(r.effort);
        const wE = classifyEffort(topWriter.effort);
        if (rE.rank > 0 && wE.rank > 0 && rE.rank < wE.rank) {
          findings.push(
            `${r.name}: reviewer effort "${r.effort}" is below ${topWriter.name}'s `
            + `"${topWriter.effort}" — reviewer effort may exceed the writer's, never fall below`,
          );
        }
      }
    }

    // Routing-table drift for agents that declare `routingType:` in their
    // frontmatter (lib/agent-drift.mjs). An `info:` finding (the unmapped
    // list) is shown but never moves the status.
    const drift = projectAgentDrift(ctx.target, { agents: roster });
    findings.push(...driftFindings(drift));

    const bad = findings.some((x) => /NO model|FABLE|at least the tier it reviews/.test(x));
    const counted = findings.filter((x) => !x.startsWith('info:'));
    return {
      status: bad ? 'fail' : (counted.length ? 'warn' : 'ok'),
      findings,
      data: { count, roster, routing: driftCounts(drift) },
    };
  },
};

// --- 4. harness drift ----------------------------------------------------
const harnessDrift = {
  id: 'harness-drift',
  title: 'Claude Code harness drift',
  vendor: 'anthropic',
  fixable: false,
  run(ctx) {
    let version;
    try {
      // execSync, not execFileSync: on Windows `claude` is a .cmd shim, which
      // only resolves through a shell. execFileSync silently failed here and the
      // check reported SKIP — a drift detector that never runs is worse than none.
      version = execSyncHidden('claude --version', { encoding: 'utf8', timeout: 20000 }).trim();
    } catch {
      return { status: 'skip', findings: ['could not run `claude --version`'] };
    }
    // baseline.json has exactly ONE writer path now: stateFile('baseline.json'),
    // i.e. ctx.stateDir here and scripts/detect.mjs's own write — both durable,
    // both under the state root, so the two can no longer diverge.
    const bl = join(ctx.stateDir, 'baseline.json');
    let prev = {};
    try { if (existsSync(bl)) prev = JSON.parse(readFileSync(bl, 'utf8')); } catch { /* ignore */ }

    const findings = [];
    if (prev.version && prev.version !== version) {
      findings.push(`version changed: ${prev.version} -> ${version} - re-verify hook matchers, run the canary`);
    }
    try {
      mkdirSync(ctx.stateDir, { recursive: true });
      writeFileSync(bl, JSON.stringify({ ...prev, version }, null, 2));
    } catch { /* ignore */ }

    const unknownFile = join(ctx.telemetryDir, 'unknown-agent-types.jsonl');
    if (existsSync(unknownFile)) {
      const types = new Set(
        readFileSync(unknownFile, 'utf8').split('\n').filter(Boolean)
          .map((l) => { try { return JSON.parse(l).agent_type; } catch { return null; } })
          .filter(Boolean),
      );
      if (types.size) findings.push(`unrecognised agent_type(s) seen: ${[...types].join(', ')}`);
    }
    return { status: findings.length ? 'warn' : 'ok', findings, data: { version } };
  },
};

// --- 5. guard canary -----------------------------------------------------
// Confirms the guards still FIRE, not merely that their config exists. A guard
// that stopped matching produces the same zero-denial record as a guard that
// was never tripped.
const guardCanary = {
  id: 'guard-canary',
  title: 'Guards actually fire (canary)',
  vendor: 'anthropic',
  fixable: false,
  run(ctx) {
    const hooks = join(ctx.pluginRoot, 'hooks');
    if (!existsSync(hooks)) return { status: 'skip', findings: ['plugin hooks directory not found'] };
    const findings = [];

    const probe = (script, payload, env = null) => {
      try {
        const out = execFileSyncHidden('node', [join(hooks, script)], {
          input: JSON.stringify(payload), encoding: 'utf8', timeout: 15000,
          ...(env ? { env: { ...process.env, ...env } } : {}),
        });
        return out.trim() ? JSON.parse(out) : null;
      } catch {
        return undefined;
      }
    };

    const denyCase = probe('spawn-guard.mjs', {
      session_id: 'canary',
      agent_type: 'main',
      tool_input: { model: 'claude-fable-5', prompt: 'canary probe, deliberately no warrant' },
    });
    if (denyCase === undefined) findings.push('spawn-guard did not run at all');
    else if (denyCase?.hookSpecificOutput?.permissionDecision !== 'deny') {
      findings.push('spawn-guard did NOT deny an unwarranted premium spawn - the guard is inert');
    }

    // The delegation guard, on payloads shaped like the real ones: a main
    // thread carries no agent_id (and no agent_type), a subagent carries
    // agent_id. Run in block mode at threshold 2 against a throwaway state
    // dir, so the probe neither depends on nor touches the operator's own
    // settings and streak file. Before this probe existed the guard keyed
    // on agent_type === 'main', matched no real payload, and nothing noticed.
    // The attended variable is pinned per probe (the default scope,
    // "attended", reads it): "1" for the lead case, "0" for a headless
    // session, which must never be counted — a canary run from `claude -p`
    // would otherwise inherit "0" and report the guard inert.
    let scratch = null;
    try {
      scratch = mkdtempSync(join(tmpdir(), 'ac-canary-'));
      const env = {
        AGENT_COMPANION_STATE_DIR: scratch,
        CLAUDE_PLUGIN_OPTION_DELEGATION_GUARD: 'block',
        CLAUDE_PLUGIN_OPTION_DELEGATION_THRESHOLD: '2',
        CLAUDE_PLUGIN_OPTION_DELEGATION_GUARD_SCOPE: 'attended',
        CLAUDE_CODE_SESSION_ATTENDED: '1',
      };
      const call = (extra, over = {}) => probe('delegation-guard.mjs', {
        session_id: 'canary-delegation', hook_event_name: 'PreToolUse', tool_name: 'Bash',
        tool_input: { command: 'echo canary' }, ...extra,
      }, { ...env, ...over });
      let workerDenied = false;
      for (let i = 0; i < 3; i += 1) {
        const w = call({ agent_id: 'canary-agent', agent_type: 'general-purpose' });
        if (w?.hookSpecificOutput?.permissionDecision === 'deny') workerDenied = true;
      }
      if (workerDenied) findings.push('delegation-guard DENIED a subagent - workers are being blocked');
      let headlessDenied = false;
      for (let i = 0; i < 3; i += 1) {
        const h = call({ session_id: 'canary-delegation-headless' }, { CLAUDE_CODE_SESSION_ATTENDED: '0' });
        if (h?.hookSpecificOutput?.permissionDecision === 'deny') headlessDenied = true;
      }
      if (headlessDenied) {
        findings.push('delegation-guard DENIED a headless session (CLAUDE_CODE_SESSION_ATTENDED=0) under scope "attended" - headless workers are being blocked');
      }
      call({});
      const mainCase = call({});
      if (mainCase === undefined) findings.push('delegation-guard did not run at all');
      else if (mainCase?.hookSpecificOutput?.permissionDecision !== 'deny') {
        findings.push('delegation-guard did NOT fire on a main-thread-shaped payload in block mode - the guard is inert');
      }
    } catch { /* could not stage the probe: say nothing rather than guess */ } finally {
      if (scratch) { try { rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort */ } }
    }

    return { status: findings.length ? 'fail' : 'ok', findings };
  },
};

// --- 6. spawn telemetry --------------------------------------------------
const spawnAudit = {
  id: 'spawn-audit',
  title: 'Spawn telemetry',
  vendor: 'anthropic',
  fixable: false,
  run(ctx) {
    const f = join(ctx.telemetryDir, 'spawns.jsonl');
    if (!existsSync(f)) return { status: 'skip', findings: ['no spawn telemetry recorded yet'] };
    const rows = readFileSync(f, 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((r) => r && !r.denied); // a review-round denial row is not a spawn: no model, nothing ran
    if (!rows.length) return { status: 'skip', findings: ['telemetry file is empty'] };

    const inherited = rows.filter((r) => r.model === '(inherited)');
    const premium = rows.filter((r) => r.model && r.model !== '(inherited)' && classifyModel(r.model).premium);
    const byModel = {};
    for (const r of rows) byModel[r.model || '?'] = (byModel[r.model || '?'] || 0) + 1;

    const findings = [];
    if (inherited.length) {
      findings.push(`${inherited.length}/${rows.length} spawns specified NO model (inherited the lead's tier)`);
    }
    findings.push(`mix: ${Object.entries(byModel).map(([m, n]) => `${m}=${n}`).join(', ')}`);
    // Project-pinned spawns (a project or user agent that pins its own model and/or
    // effort) are the operator's tier choice and the guard no longer judges them by
    // weight, so they are counted apart: their over/under against the table is
    // information, not a warning.
    const pinnedRows = rows.filter((r) => r.project_pinned === true);
    const declared = rows.filter((r) => r.fit && r.project_pinned !== true);
    // Two yardsticks, counted apart: a weight's row (a WEIGHT line, a
    // WARRANT's weight, or a TYPE's preset weight) and reviewer parity (a
    // review sized to its WRITER, or held to the F1 floor with none), whose
    // rows carry a declared_writer and/or no declared_weight at all.
    const isParityRow = (r) => !!r.declared_writer || typeof r.declared_weight !== 'number';
    const fitLine = (label, set) => {
      const n = (v) => set.filter((r) => r.fit === v).length;
      return `${label}: over=${n('over')} under=${n('under')} fit=${n('fit')} of ${set.length}` +
        (n('under') ? ' - under-provisioned spawns ship wrong code; see the evaluate skill' : '');
    };
    const weightRows = declared.filter((r) => !isParityRow(r));
    const parityRows = declared.filter(isParityRow);
    if (weightRows.length) findings.push(fitLine('fit where a weight or task type was declared', weightRows));
    if (parityRows.length) findings.push(fitLine('fit of reviewers sized to their writer (reviewer parity)', parityRows));
    if (pinnedRows.length) {
      const pn = (v) => pinnedRows.filter((r) => r.fit === v).length;
      findings.push(`pinned by project definitions: ${pinnedRows.length} spawns, of which over=${pn('over')} under=${pn('under')} fit=${pn('fit')} against the table (not judged)`);
    }
    // Once haiku is flagged retired (config/model-tiers.json
    // tiers.haiku.retired: true), the routing table stops sending anything
    // there on its own — an empty haiku bucket is then the CORRECT outcome,
    // not a finding. Skip the nag rather than nagging for a tier that is
    // supposed to sit idle.
    const haikuRetired = !!retirement('haiku')?.retired;
    if (!haikuRetired && !rows.some((r) => /haiku/i.test(r.model || ''))) {
      findings.push('no haiku spawns recorded - the cheapest tier is going unused');
    }
    // Rung-level effort drift: right MODEL tier, but effort below the ladder
    // rung the routing table recommended for the declared weight. `fit` from
    // evaluateFit() already folds a model mismatch and an effort mismatch
    // into one "under" verdict; this narrows to the effort-only case (model
    // alias matches fit_expected's own model) so a genuinely under-tiered
    // model is not double-counted here.
    const effortOnlyUnder = declared.filter((r) => {
      if (r.fit !== 'under' || !r.fit_expected || !r.model) return false;
      const expModel = String(r.fit_expected).split('/')[0];
      return classifyModel(r.model).alias === expModel;
    });
    if (effortOnlyUnder.length) {
      findings.push(
        `${effortOnlyUnder.length} spawn(s) ran at the right model but a lower effort than the recommended ` +
        `ladder rung (e.g. sonnet/medium spawned where the table said sonnet/high) - see fit_expected per row`,
      );
    }
    return {
      status: (inherited.length || rows.some((r) => r.fit === 'under' && r.project_pinned !== true)) ? 'warn' : 'ok',
      findings,
      data: { total: rows.length, premium: premium.length },
    };
  },
};

// --- 7. plugin manifests -------------------------------------------------
// Added after shipping an invalid manifest to a marketplace. `claude plugin
// validate` existed the whole time and takes a second to run; the manifest had
// been written by copying a working reference plugin that happened not to use
// the field that was wrong, so there was nothing to compare against. Validating
// against a known-good EXAMPLE is not validating against the SCHEMA.
const pluginManifests = {
  id: 'plugin-manifest',
  title: 'Plugin / marketplace manifest validity',
  vendor: 'anthropic',
  fixable: false,
  run(ctx) {
    const targets = [];
    const mk = join(ctx.target, '.claude-plugin', 'marketplace.json');
    if (existsSync(mk)) targets.push(['marketplace', ctx.target]);

    const pluginsDir = join(ctx.target, 'plugins');
    if (existsSync(pluginsDir)) {
      for (const d of readdirSync(pluginsDir)) {
        const p = join(pluginsDir, d);
        if (existsSync(join(p, '.claude-plugin', 'plugin.json'))) targets.push([`plugin:${d}`, p]);
      }
    }
    if (existsSync(join(ctx.target, '.claude-plugin', 'plugin.json'))) {
      targets.push([`plugin:${basename(ctx.target)}`, ctx.target]);
    }
    if (!targets.length) return { status: 'skip', findings: ['no plugin or marketplace manifests here'] };

    const findings = [];
    let failed = false;
    for (const [label, path] of targets) {
      let out;
      try {
        // --strict so warnings (unknown fields, missing metadata) surface here
        // rather than at publish time. execSync for the Windows .cmd shim.
        out = execSyncHidden(`claude plugin validate "${path}" --strict`, { encoding: 'utf8', timeout: 60000 });
      } catch (e) {
        failed = true;
        const text = `${e.stdout || ''}${e.stderr || ''}`.trim() || e.message;
        for (const line of text.split(/\r?\n/)) {
          const t = line.trim();
          if (t.startsWith('❯') || /error|warning|failed/i.test(t)) findings.push(`${label}: ${t}`);
        }
        continue;
      }
      if (/warning/i.test(out)) findings.push(`${label}: passed with warnings`);
    }
    // Version parity. marketplace.json may declare plugins[].version, and the
    // docs say Claude Code always prefers plugin.json - so the two must never
    // drift. The claude.ai plugin directory keys on the manifest, so a release
    // that bumps plugin.json alone is invisible there (it sat at 0.1.1 through
    // eight releases). Enforced here so it is a check, not a memory.
    if (existsSync(mk)) {
      try {
        const m = JSON.parse(readFileSync(mk, 'utf8'));
        for (const e of m.plugins || []) {
          if (!e.source || !String(e.source).startsWith('.')) continue; // external sources: nothing local to compare
          const pj = join(ctx.target, e.source, '.claude-plugin', 'plugin.json');
          if (!existsSync(pj)) continue;
          const v = JSON.parse(readFileSync(pj, 'utf8')).version;
          if (!e.version) {
            findings.push('marketplace: ' + e.name + ' declares no version in marketplace.json - the claude.ai directory will not see releases; set it equal to plugin.json (' + v + ')');
          } else if (v && v !== e.version) {
            failed = true;
            findings.push('marketplace: ' + e.name + ' is ' + e.version + ' in marketplace.json but ' + v + ' in plugin.json - bump both on every release');
          }
        }
      } catch (err) { findings.push('marketplace: could not compare versions: ' + err.message); }
    }
    return { status: failed ? 'fail' : (findings.length ? 'warn' : 'ok'), findings };
  },
};

// --- 8. routing doc freshness ---------------------------------------------
// docs/ROUTING.md is generated from config/model-tiers.json. A generated doc
// that is not regenerated is a hand-written doc with extra steps: it drifts the
// moment the config changes, and a reader then sees a table the guards no
// longer enforce. This check makes "self-generating" enforced rather than
// remembered — and --fix regenerates it.
const routingDoc = {
  id: 'routing-doc',
  title: 'Routing table doc matches config',
  vendor: 'anthropic',
  fixable: true,
  run(ctx) {
    const script = join(ctx.pluginRoot, 'scripts', 'routing-table.mjs');
    const docPath = join(ctx.pluginRoot, 'docs', 'ROUTING.md');
    if (!existsSync(script)) return { status: 'skip', findings: ['routing-table.mjs not found'] };
    let fresh;
    try {
      fresh = execSyncHidden(`node "${script}"`, { encoding: 'utf8', timeout: 20000 });
    } catch (e) {
      return { status: 'error', findings: [`renderer threw: ${e.message}`] };
    }
    // The recommend skill carries a generated task-type block too (so it
    // works in a session with no shell) -- same staleness rule applies.
    const skillPath = join(ctx.pluginRoot, 'skills', 'recommend', 'SKILL.md');
    const norm = (s) => s.replace(/\r\n/g, '\n');
    const findings = [];
    let skillStale = false;
    if (existsSync(skillPath)) {
      try {
        const block = norm(execSyncHidden(`node "${script}" --task-type-block`, { encoding: 'utf8', timeout: 20000 })).trimEnd();
        const skillText = norm(readFileSync(skillPath, 'utf8'));
        if (!skillText.includes(block)) {
          skillStale = true;
          findings.push('skills/recommend/SKILL.md task-type block is STALE relative to config/model-tiers.json - --fix re-syncs it');
        }
      } catch (e) {
        findings.push(`could not check the recommend skill block: ${e.message}`);
      }
    }
    if (!existsSync(docPath)) {
      return { status: 'warn', findings: ['docs/ROUTING.md does not exist - --fix generates it', ...findings], data: { fresh, docPath, script, skillPath, skillStale } };
    }
    const same = norm(readFileSync(docPath, 'utf8')) === norm(fresh);
    if (!same) findings.unshift('docs/ROUTING.md is STALE relative to config/model-tiers.json - readers see a table the guards no longer enforce; --fix regenerates');
    return {
      status: findings.length ? 'warn' : 'ok',
      findings,
      data: { fresh, docPath, script, skillPath, skillStale },
    };
  },
  fix(ctx, prev) {
    writeFileSync(prev.data.docPath, prev.data.fresh);
    const done = ['regenerated docs/ROUTING.md from config'];
    if (prev.data.skillStale) {
      execSyncHidden(`node "${prev.data.script}" --sync-skill "${prev.data.skillPath}"`, { encoding: 'utf8', timeout: 20000 });
      done.push('re-synced the task-type block in skills/recommend/SKILL.md');
    }
    return done;
  },
};

// --- 9. memory index ceiling ----------------------------------------------
// Claude Code's native auto-memory loader only reads the FIRST 200 lines or
// the first 25KB of MEMORY.md, whichever it hits first, and the CLI now warns
// about an oversized index natively. This check only mirrors those limits so
// an audit report shows the same numbers; the audit's real memory check is
// reachability (memory-index). WARN when an index is over a limit.
const MEMORY_CEILING_FAIL_BYTES = 25600; // 25 KiB, the CLI load limit
const MEMORY_CEILING_FAIL_LINES = 200;

const memoryIndexCeiling = {
  id: 'memory-index-ceiling',
  title: 'Memory index load ceiling',
  vendor: 'anthropic',
  fixable: false,
  run(ctx) {
    const root = memoryRoot();
    let files;
    try {
      files = discoverFiles(root).filter((f) => f.fileRel === 'MEMORY.md');
    } catch {
      return { status: 'skip', findings: ['could not enumerate the memory corpus'] };
    }
    if (!files.length) return { status: 'skip', findings: ['no MEMORY.md found under any project memory directory'] };

    const rows = files.map((f) => {
      let lines = 0;
      try {
        // `wc -l`-style count: a trailing newline (the common case) ends the
        // last line rather than starting an extra empty one.
        const parts = readFileSync(f.absPath, 'utf8').split(/\r?\n/);
        lines = (parts.length && parts[parts.length - 1] === '') ? parts.length - 1 : parts.length;
      } catch { /* size-only */ }
      const bytes = f.size;
      const status = (bytes > MEMORY_CEILING_FAIL_BYTES || lines > MEMORY_CEILING_FAIL_LINES) ? 'warn' : 'ok';
      return {
        project: f.project,
        bytes,
        lines,
        status,
        pctBytes: +((bytes / MEMORY_CEILING_FAIL_BYTES) * 100).toFixed(1),
        pctLines: +((lines / MEMORY_CEILING_FAIL_LINES) * 100).toFixed(1),
      };
    });
    rows.sort((a, b) => b.bytes - a.bytes);

    const findings = rows.map((r) => `${r.project}: ${r.bytes}B / ${r.lines} lines`
      + ` — ${r.pctBytes}% of the ${MEMORY_CEILING_FAIL_BYTES}B cliff, ${r.pctLines}% of the ${MEMORY_CEILING_FAIL_LINES}-line cliff`
      + (r.status !== 'ok' ? ` [${r.status.toUpperCase()}]` : ''));
    const worst = rows[0];
    findings.push(`worst offender: ${worst.project} (${worst.bytes}B / ${worst.lines} lines, `
      + `${worst.pctBytes}% / ${worst.pctLines}% of the hard ceiling)`);

    const failing = rows.filter((r) => r.status === 'fail');
    const warning = rows.filter((r) => r.status === 'warn');
    return {
      status: failing.length ? 'fail' : (warning.length ? 'warn' : 'ok'),
      findings,
      data: { rows, worst },
    };
  },
};

// --- 10. memory store forks -------------------------------------------------
// The auto-memory directory is keyed by an encoding of the working-directory
// path (":\/ " -> "-"), so the SAME project reached via two different paths —
// a Windows drive letter, a WSL mount, a native Linux path — silently becomes
// two or more independent stores with no cross-link between them. Detected
// with three cheap filesystem signals only: no index, no embeddings. Strictly
// read-only and proposal-only — this check never moves or deletes a file.
function normalizedProjectKey(dirName) {
  // Windows: "<drive>--Users-<user>-<rest>".
  let m = dirName.match(/^[A-Za-z]--Users-[^-]+-(.+)$/);
  if (m) return m[1];
  // Any path that resolves through a home directory (WSL, native Linux,
  // macOS): "...-home-<user>-<rest>". Deliberately unanchored at the front —
  // WSL distro-prefix spellings vary (--wsl--Ubuntu-, --wsl-localhost-ubuntu-,
  // ...) and the home segment is the reliable landmark, not the distro name.
  m = dirName.match(/-home-[^-]+-(.+)$/);
  if (m) return m[1];
  // No recognised prefix: leave it unchanged. An unnormalised name only ever
  // matches itself — prefer missing a fork over inventing one.
  return dirName;
}

function fmtLocalDate(ms) {
  if (!ms) return '(no files)';
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;

const memoryStoreForks = {
  id: 'memory-store-forks',
  title: 'Memory store forks (one project, multiple paths)',
  vendor: 'anthropic',
  fixable: false,
  run(ctx) {
    const root = memoryRoot();
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      return { status: 'skip', findings: ['could not read the memory projects root'] };
    }

    const stores = [];
    const now = Date.now();
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const mdir = join(root, e.name, 'memory');
      if (!existsSync(mdir)) continue;
      let files;
      try { files = readdirSync(mdir).filter((f) => f.endsWith('.md')); } catch { continue; }
      let totalBytes = 0;
      let newestMs = 0;
      let recent90d = 0;
      for (const f of files) {
        let st;
        try { st = statSync(join(mdir, f)); } catch { continue; } // unreadable: skip, don't guess
        totalBytes += st.size;
        if (st.mtimeMs > newestMs) newestMs = st.mtimeMs;
        if (now - st.mtimeMs <= NINETY_DAYS_MS) recent90d++;
      }
      stores.push({
        project: e.name,
        mdir,
        files: new Set(files),
        fileCount: files.length,
        totalBytes,
        newestMs,
        recent90d,
        key: normalizedProjectKey(e.name),
      });
    }
    if (!stores.length) return { status: 'skip', findings: ['no memory stores found under the projects root'] };

    const groups = new Map();
    for (const s of stores) {
      if (!groups.has(s.key)) groups.set(s.key, []);
      groups.get(s.key).push(s);
    }
    const forkGroups = [...groups.values()].filter((g) => g.length > 1);
    if (!forkGroups.length) {
      return { status: 'ok', findings: ['no project reached from more than one path — no forks detected'] };
    }

    const findings = [];
    const data = [];
    for (const group of forkGroups) {
      // Newest mtime is what distinguishes live from dead — a store nobody
      // has written to in months is not "smaller", it is abandoned.
      const sorted = [...group].sort((a, b) => b.newestMs - a.newestMs);
      const [live, ...dead] = sorted;
      findings.push(`FORK GROUP "${live.key}": ${group.length} stores share this project`);
      for (const s of sorted) {
        const role = s === live ? 'LIVE (newest)' : 'looks dead';
        findings.push(`  [${role}] ${s.project} — ${s.fileCount} files, ${s.totalBytes}B, `
          + `newest ${fmtLocalDate(s.newestMs)}, ${s.recent90d} file(s) touched in the last 90d`);
      }

      const groupData = { key: live.key, live: live.project, dead: [] };
      for (const d of dead) {
        const uniqueToDead = [...d.files].filter((f) => !live.files.has(f));
        const uniqueToLive = [...live.files].filter((f) => !d.files.has(f));
        const overlap = [...d.files].filter((f) => live.files.has(f));
        let identical = 0;
        let deadLarger = 0;
        let liveLarger = 0;
        const deadLargerFiles = [];
        for (const f of overlap) {
          try {
            const a = readFileSync(join(d.mdir, f));
            const b = readFileSync(join(live.mdir, f));
            if (a.equals(b)) { identical++; continue; }
            if (a.length > b.length) { deadLarger++; deadLargerFiles.push(f); } else { liveLarger++; }
          } catch { /* unreadable: leave it out rather than guess */ }
        }
        findings.push(`  ${d.project} vs live: ${uniqueToDead.length} file(s) unique to this store, `
          + `${uniqueToLive.length} unique to live; of ${overlap.length} shared: ${identical} identical, `
          + `${liveLarger} live-larger, ${deadLarger} DEAD-LARGER`);
        if (deadLargerFiles.length) {
          findings.push('    inspect before archiving — dead copy is larger, may hold content the live '
            + `store lost: ${deadLargerFiles.join(', ')}`);
        }
        groupData.dead.push({
          store: d.project,
          fileCount: d.fileCount,
          bytes: d.totalBytes,
          newest: fmtLocalDate(d.newestMs),
          uniqueToDead: uniqueToDead.length,
          uniqueToLive: uniqueToLive.length,
          overlap: overlap.length,
          identical,
          liveLarger,
          deadLarger,
          deadLargerFiles,
        });
      }
      findings.push(`  PROPOSAL (nothing moved): ${live.project} looks live; `
        + `${dead.map((d) => d.project).join(', ')} look dead. Inspect the dead-larger file(s) above by `
        + 'hand before archiving anything — memory-doctor.mjs is the precedent for a non-destructive move, '
        + 'but running it is a separate, human-approved step.');
      data.push(groupData);
    }

    return { status: 'warn', findings, data: { groups: data } };
  },
};

// --- 11. memory near-duplicates ---------------------------------------------
// Surfaces memories that may say the same thing twice, or disagree, for a
// human or a model to adjudicate. Reuses the BM25 engine in
// hooks/lib/memory-index.mjs rather than scoring similarity a second way.
//
// Calling search() once per chunk against the FULL corpus re-tokenizes every
// other chunk on every call — ~87s measured against the real ~1400-chunk
// corpus. Building a coarse inverted index once and handing search() only
// each chunk's own small candidate pool keeps the exact same scoring
// function — nothing about BM25 is reimplemented, only candidate
// generation — and drops that to ~3s.
const NEAR_DUP_THRESHOLD = 80;
const NEAR_DUP_CAP = 20;
const NEAR_DUP_SIG_TERMS = 12;
const NEAR_DUP_MAX_CANDIDATES = 200;

const memoryNearDuplicates = {
  id: 'memory-near-duplicates',
  title: 'Memory near-duplicates',
  vendor: 'anthropic',
  fixable: false,
  run(ctx) {
    const root = memoryRoot();
    let index;
    try {
      ({ index } = loadOrBuildIndex({ root, dataDirPath: dataDir(), rebuildIfStale: true }));
    } catch {
      return { status: 'skip', findings: ['could not build the memory index'] };
    }
    const chunks = (index && index.chunks) || [];
    if (chunks.length < 2) return { status: 'skip', findings: ['not enough indexed content to compare'] };

    let tokSets;
    try {
      tokSets = chunks.map((c) => new Set(tokenize(c.text)));
    } catch {
      return { status: 'skip', findings: ['could not tokenize the corpus'] };
    }
    const df = new Map();
    for (const set of tokSets) for (const t of set) df.set(t, (df.get(t) || 0) + 1);
    const postings = new Map();
    for (let i = 0; i < tokSets.length; i++) {
      for (const t of tokSets[i]) {
        if (!postings.has(t)) postings.set(t, []);
        postings.get(t).push(i);
      }
    }
    const candidatesFor = (i) => {
      const terms = [...tokSets[i]].sort((a, b) => (df.get(a) || 0) - (df.get(b) || 0)).slice(0, NEAR_DUP_SIG_TERMS);
      const seen = new Set();
      for (const t of terms) {
        for (const j of postings.get(t) || []) {
          if (j === i) continue;
          seen.add(j);
          if (seen.size >= NEAR_DUP_MAX_CANDIDATES) break;
        }
        if (seen.size >= NEAR_DUP_MAX_CANDIDATES) break;
      }
      return [...seen];
    };

    const isArchive = (f) => /(^|\/)archive\//.test(f);
    const sameFile = (a, b) => a.project === b.project && a.file === b.file;
    // A pair sharing a filename is the SAME memory living in more than one
    // place — an archive/ copy left next to its live twin, or exactly the
    // cross-store forks memory-store-forks already finds and byte-compares
    // precisely. Reporting it again here would just echo that check with a
    // fuzzier instrument; this check's job is DIFFERENT memories that may
    // overlap or disagree, so same-name-different-location pairs are left out.
    const sameNameElsewhere = (a, b) => !sameFile(a, b) && basename(a.file) === basename(b.file);

    let candidateError = false;
    const best = new Map(); // "i-j" (i<j) -> highest score seen for that pair
    for (let i = 0; i < chunks.length; i++) {
      const cand = candidatesFor(i);
      if (!cand.length) continue;
      const pool = cand.map((j) => chunks[j]);
      let hits;
      try {
        hits = search(pool, chunks[i].text, { limit: 8 });
      } catch { candidateError = true; continue; }
      for (const h of hits) {
        const j = cand[pool.indexOf(h.chunk)];
        const a = chunks[i];
        const b = chunks[j];
        if (sameFile(a, b)) continue;
        if (isArchive(a.file) && isArchive(b.file)) continue;
        if (sameNameElsewhere(a, b)) continue;
        if (h.score < NEAR_DUP_THRESHOLD) continue;
        const key = i < j ? `${i}-${j}` : `${j}-${i}`;
        const prev = best.get(key);
        if (!prev || h.score > prev) best.set(key, h.score);
      }
    }
    if (candidateError && best.size === 0) {
      return { status: 'skip', findings: ['similarity search failed for every chunk'] };
    }

    const pairs = [...best.entries()]
      .map(([k, score]) => { const [i, j] = k.split('-').map(Number); return { i, j, score }; })
      .sort((a, b) => b.score - a.score);

    const findings = [
      'High lexical similarity means NEAR-DUPLICATION, not contradiction: two memories that '
      + 'disagree about the same flag or fact can score just as high as two that agree. This '
      + 'check can only say a pair is worth a human or model look — never that they contradict.',
    ];
    if (!pairs.length) {
      findings.push(`no pairs scored >= ${NEAR_DUP_THRESHOLD} across ${chunks.length} chunks — nothing to review`);
      return { status: 'ok', findings, data: { threshold: NEAR_DUP_THRESHOLD, total: 0 } };
    }

    findings.push(`${pairs.length} pair(s) scored >= ${NEAR_DUP_THRESHOLD} `
      + `(threshold tuned against this operator's real ${chunks.length}-chunk corpus); `
      + `showing the top ${Math.min(NEAR_DUP_CAP, pairs.length)}:`);
    for (const p of pairs.slice(0, NEAR_DUP_CAP)) {
      const a = chunks[p.i];
      const b = chunks[p.j];
      findings.push(`  ${p.score.toFixed(1).padStart(6)}  [${a.project}/${a.file}${a.heading ? ` > ${a.heading}` : ''}]`
        + `  <->  [${b.project}/${b.file}${b.heading ? ` > ${b.heading}` : ''}]`);
    }

    return {
      status: 'warn',
      findings,
      data: { threshold: NEAR_DUP_THRESHOLD, total: pairs.length, shown: pairs.slice(0, NEAR_DUP_CAP) },
    };
  },
};

// --- 12. telemetry coverage ------------------------------------------------
// spawns.jsonl is the guard's own account of what it saw — a guard that has
// gone silent (renamed matcher, a config flag flipped off, an exception
// before the append) produces exactly the same empty log as a quiet day.
// Transcripts are independent ground truth: every real `Agent` tool_use call
// is written there by the harness, outside this plugin's control. This check
// is not fixable — a silent guard needs a person to look at it, not a repair.
const telemetryCoverageCheck = {
  id: 'telemetry-coverage',
  title: 'Guard telemetry coverage vs. transcripts',
  vendor: 'anthropic',
  fixable: false,
  async run(ctx) {
    let result;
    try {
      result = await telemetryCoverage({ days: ctx.days || 7, partialRatio: opt('coverage_partial_ratio', 0.5), maxMs: ctx.coverageMaxMs });
    } catch (e) {
      return { status: 'skip', findings: [`coverage check failed: ${e.message}`] };
    }
    const bad = result.days.filter((d) => d.status === 'silent' || d.status === 'partial');
    const findings = bad.map((d) => `${d.day}: ${d.status.toUpperCase()} — ${d.transcriptSpawns} transcript Agent spawn(s), `
      + `${d.telemetryRows} spawns.jsonl row(s)${d.partialDay ? ' (today, still in progress)' : ''}`);
    if (result.scope && result.scope.sentence) {
      const unknown = result.days.filter((d) => d.status === 'unknown').map((d) => d.day);
      findings.push(`transcripts ${result.scope.sentence}: ${unknown.length} day(s) unknown (may be undercounted)${unknown.length ? `: ${unknown.join(', ')}` : ''}`);
    }
    if (result.notRead && result.notRead.files > 0) findings.push(result.notRead.sentence);
    // 0.36.22: days the time limit left unknown may hide a silent guard: not 'ok'.
    const unknownDays = result.days.some((d) => d.status === 'unknown');
    return { status: bad.length || unknownDays || (result.notRead && result.notRead.files > 0) ? 'warn' : 'ok', findings, data: result };
  },
};

// --- 13. brevity canary ---------------------------------------------------
// guardCanary (above) proves the spawn/delegation guards still fire. This
// proves the OTHER live-wiring path added alongside them: the reporting
// contract (hooks/lib/brevity.mjs) actually reaching a spawned agent's own
// prompt, and the standing-rules engine (hooks/lib/rules.mjs) actually
// injecting - and, just as important, actually staying silent when nothing
// matches. A feature that is installed but never wired into the prompt a
// subagent receives produces the same "nothing to report" silence as one
// that was never built, so this spawns the real hooks as child processes and
// inspects their actual stdout rather than reading config and assuming it
// is honoured.
//
// Every payload's session_id starts with "canary": isCanarySession() in
// hooks/lib/context.mjs drops any telemetry row keyed on such a session_id
// before it is ever written (appendLog, noteAgentType), so these probes can
// never inflate the very telemetry the audit (and this check) reads back -
// the same convention guardCanary relies on above, and for the same reason:
// a probe that pollutes the metric it exists to check is the failure this
// plugin exists to catch, not commit.
//
// Same env-isolation convention as guardCanary: no override is set here, so
// each hook reads the CALLER's real ~/.claude/agent-companion/config
// (brevity on/off, standing rules), exactly as it would for a live spawn.
// That is deliberate parity with guardCanary, not an oversight - but it does
// mean an operator who has genuinely turned a feature off will see this
// check report it as "not reaching a spawn", which is the literal truth for
// their configuration, not a false alarm.
const brevityCanary = {
  id: 'brevity-canary',
  title: 'Reporting contract actually reaches a spawn',
  vendor: 'anthropic',
  fixable: false,
  async run(ctx) {
    const hooks = join(ctx.pluginRoot, 'hooks');
    if (!existsSync(hooks)) return { status: 'skip', findings: ['plugin hooks directory not found'] };

    const required = [
      'spawn-guard.mjs',
      'standing-rules.mjs',
      'subagent-brevity.mjs',
      join('lib', 'brevity.mjs'),
      join('lib', 'rules.mjs'),
    ];
    const missing = required.filter((f) => !existsSync(join(hooks, f)));
    if (missing.length) return { status: 'skip', findings: [`required module(s) missing: ${missing.join(', ')}`] };

    // Read the marker straight from the module that owns it, rather than
    // hardcoding the string here - via a DYNAMIC import, not a static one, so
    // a broken or moved brevity.mjs SKIPs this one check instead of taking
    // every other check in this file down with it at module-load time (the
    // same reasoning lib/rules.mjs's own banner gives for its own dynamic
    // import of brevity.mjs).
    let CONTRACT_MARKER;
    try {
      ({ CONTRACT_MARKER } = await import(pathToFileURL(join(hooks, 'lib', 'brevity.mjs')).href));
      if (!CONTRACT_MARKER) throw new Error('CONTRACT_MARKER export is missing or empty');
    } catch (e) {
      return { status: 'skip', findings: [`could not read CONTRACT_MARKER from hooks/lib/brevity.mjs: ${e.message}`] };
    }

    const findings = [];

    const probe = (script, payload, args = []) => {
      try {
        const out = execFileSyncHidden('node', [join(hooks, script), ...args], {
          input: JSON.stringify(payload), encoding: 'utf8', timeout: 15000,
        });
        return out.trim() ? JSON.parse(out) : null; // null: ran fine, said nothing
      } catch {
        return undefined; // did not run, or produced unparseable output
      }
    };

    // --- 1. spawn-guard.mjs: cheap-model spawn is allowed AND rewritten ----
    const spawnOut = probe('spawn-guard.mjs', {
      session_id: 'canary-brevity-spawn',
      agent_type: 'main',
      tool_input: {
        model: 'haiku',
        subagent_type: 'general-purpose',
        prompt: 'canary probe for the reporting contract - deliberately unremarkable content',
      },
    });
    if (spawnOut === undefined) {
      findings.push('spawn-guard.mjs: did not run at all on the canary payload');
    } else if (spawnOut?.hookSpecificOutput?.permissionDecision) {
      // A let-through carries NO decision: "allow" would also skip the
      // permission prompt, "deny"/"ask" would stop a cheap spawn.
      findings.push(`spawn-guard.mjs: answered a cheap-model canary spawn with permissionDecision "${spawnOut.hookSpecificOutput.permissionDecision}" - expected a let-through with no decision`);
    } else {
      const rewritten = String(spawnOut.hookSpecificOutput?.updatedInput?.prompt || '');
      if (!rewritten.includes(CONTRACT_MARKER)) {
        findings.push('spawn-guard.mjs: allowed the canary spawn but the prompt was NOT rewritten with the reporting contract - the contract is INERT: installed but never reaching a real spawn');
      }
    }

    // --- 2. standing-rules.mjs --event session-start: fires unconditionally
    const ssOut = probe('standing-rules.mjs', { session_id: 'canary-brevity-session-start' }, ['--event', 'session-start']);
    if (ssOut === undefined) {
      findings.push('standing-rules.mjs --event session-start: did not run at all');
    } else if (!ssOut?.hookSpecificOutput?.additionalContext) {
      findings.push('standing-rules.mjs --event session-start: emitted no additionalContext - the built-in session-start rules (e.g. "delegate-first", gate: null) never fired');
    }

    // --- 3. standing-rules.mjs --event user-prompt: both directions -------
    let copyablePromptThen = null;
    try {
      const { readRules } = await import(pathToFileURL(join(hooks, 'lib', 'rules.mjs')).href);
      const rule = readRules().rules.find((r) => r.id === 'copyable-prompt');
      if (rule && rule.enabled) copyablePromptThen = rule.then;
    } catch { /* handled below by the finding this produces when it stays null */ }

    if (!copyablePromptThen) {
      findings.push('standing-rules.mjs: could not read an enabled "copyable-prompt" built-in rule to probe against - skipping the user-prompt directions');
    } else {
      const matchOut = probe(
        'standing-rules.mjs',
        { session_id: 'canary-brevity-user-prompt-match', prompt: 'Please write me a prompt for onboarding a new hire.' },
        ['--event', 'user-prompt'],
      );
      if (matchOut === undefined) {
        findings.push('standing-rules.mjs --event user-prompt (matching case): did not run at all');
      } else if (!String(matchOut?.hookSpecificOutput?.additionalContext || '').includes(copyablePromptThen)) {
        findings.push("standing-rules.mjs --event user-prompt: a prompt matching the built-in \"copyable-prompt\" rule did NOT surface that rule's directive - the rule engine is not firing");
      }

      const noMatchOut = probe(
        'standing-rules.mjs',
        { session_id: 'canary-brevity-user-prompt-nomatch', prompt: 'canary marker: filler text about lunch and the weather, nothing rule-shaped here' },
        ['--event', 'user-prompt'],
      );
      if (noMatchOut === undefined) {
        findings.push('standing-rules.mjs --event user-prompt (non-matching case): did not run at all');
      } else if (noMatchOut !== null) {
        findings.push('standing-rules.mjs --event user-prompt: a prompt matching NO rule still emitted additionalContext - the rule engine is firing on everything, which is as broken as never firing');
      }
    }

    // --- 4. subagent-brevity.mjs --event start: no double-injection --------
    // A fresh agent_id per run: the hook skips a repeat start for an id it has
    // seen in the last 24h (brevity-started marker), so a fixed id made the
    // second audit of a day read silence as "self-heal inert".
    const runTag = `${process.pid}-${Date.now().toString(36)}`;
    const alreadyHas = probe('subagent-brevity.mjs', {
      session_id: 'canary-brevity-sub-a',
      agent_id: `canary-brevity-agent-a-${runTag}`,
      agent_type: 'general-purpose',
      agent_prompt: `some prior brief text\n\n${CONTRACT_MARKER}\nalready injected by spawn-guard`,
    }, ['--event', 'start']);
    if (alreadyHas === undefined) {
      findings.push('subagent-brevity.mjs --event start (already-injected case): did not run at all');
    } else if (alreadyHas !== null) {
      findings.push('subagent-brevity.mjs --event start: re-injected the contract into a prompt that already had it - double-injection, paying the token cost twice');
    }

    const missingIt = probe('subagent-brevity.mjs', {
      session_id: 'canary-brevity-sub-b',
      agent_id: `canary-brevity-agent-b-${runTag}`,
      agent_type: 'general-purpose',
      agent_prompt: 'some prior brief text with no reporting contract in it at all',
    }, ['--event', 'start']);
    // Its own once-per-agent marker is of no use to anyone after this run: remove it, so repeated audits leave
    // no `canary-brevity-agent-b-*.seen` files behind in brevity-started/ (the hook prunes only after 24 h).
    try { rmSync(join(stateDir(), 'brevity-started', `canary-brevity-agent-b-${runTag}.seen`), { force: true }); } catch { /* best effort */ }
    if (missingIt === undefined) {
      findings.push('subagent-brevity.mjs --event start (missing case): did not run at all');
    } else if (!String(missingIt?.hookSpecificOutput?.additionalContext || '').includes(CONTRACT_MARKER)) {
      findings.push('subagent-brevity.mjs --event start: a prompt with no reporting contract was not topped up - the self-heal path is inert');
    }

    return { status: findings.length ? 'fail' : 'ok', findings };
  },
};

// --- 14. memory vault drift --------------------------------------------
// See docs/adr/0001-memory-corpus-backup-vault.md. Not fixable from here —
// same posture as telemetry-coverage: a stale or uninitialized vault needs
// `node scripts/memory-vault.mjs sync`/`init` run by a person or the
// scheduled routine, not an automatic repair from an audit pass.
const MEMORY_VAULT_STALE_DAYS = 2; // daily cadence; one day's grace before warning
// A single 'locked' is an ordinary race between two syncs. A run of them is not.
const MEMORY_VAULT_SKIP_RUN = 2;
const memoryVaultDrift = {
  id: 'memory-vault-drift',
  title: 'Memory vault backup drift',
  vendor: 'anthropic',
  fixable: false,
  run(ctx) {
    // Read the vault's own record FIRST, before any gate. This check used to
    // open with `if (!opt('memory_vault', false)) return skip` — and it is
    // reachable only through audit.mjs, which is CLI-only, so for as long as
    // opt() could not see settings.json the one check written to notice a
    // vault that had stopped backing up skipped before it looked at anything.
    // The option still decides the verdict, but it no longer decides alone:
    // sync() now records every attempt, and a record that CONTRADICTS how the
    // option reads here is reported whichever way it resolves.
    let s;
    try {
      s = memoryVaultStatus();
    } catch (e) {
      return { status: 'skip', findings: [`could not read vault status: ${e.message}`] };
    }
    const enabled = !!s.enabled;
    const attempt = s.lastAttemptAt
      ? `last sync attempt ${s.lastAttemptAt} → ${s.lastAttemptOutcome}`
        + `${s.lastAttemptReason ? ` (${s.lastAttemptReason})` : ''}`
      : 'no sync attempt has ever been recorded';

    // The unambiguous contradiction: the option reads ON here, and the last
    // attempt was refused because it read OFF there. One option, two answers.
    // That is an option failing to reach the context that runs the sync, and
    // it cannot be a setting anyone chose — so it is reported on the first
    // audit after it happens, with no staleness window to wait out.
    if (enabled && s.lastAttemptReason === 'disabled') {
      return {
        status: 'fail',
        findings: [
          `memory_vault reads ON here but the last sync attempt was refused as disabled — ${attempt}`,
          `${s.consecutiveSkips} consecutive attempt(s) have done no work; the option is not `
            + 'reaching the context that runs the sync (a scheduled or CLI run sees no '
            + 'CLAUDE_PLUGIN_OPTION_* env vars — those exist only inside hooks)',
          s.lastSyncAt
            ? `the last sync that actually ran was ${s.lastSyncAt} (${s.runDaysAgo}d ago)`
            : 'no sync has ever actually run',
        ],
        data: s,
      };
    }

    if (!enabled) {
      // Deliberately off stays a skip — but the trace goes into the report, so
      // a vault that WAS being backed up and is now being turned away is
      // visible as something other than an absence.
      const findings = ['memory vault is disabled (memory_vault option is off)', attempt];
      if (s.lastSyncAt) {
        findings.push(`the vault has been synced before (last real run ${s.lastSyncAt}, `
          + `${s.runDaysAgo}d ago) — if that was not meant to stop, re-enable the memory_vault option`);
      }
      return { status: 'skip', findings };
    }

    if (!s.initialized) {
      return {
        status: 'warn',
        findings: [
          `vault not initialized at ${s.dir} — run: node scripts/memory-vault.mjs init`,
          attempt,
        ],
        data: s,
      };
    }
    // A vault that fails the read-only guards (its .git is a link to another
    // repository, or its marker sits in a repository the plugin did not
    // create) is not backing anything up, and sync refuses it every time.
    if (s.refused) {
      return {
        status: 'fail',
        findings: [`vault at ${s.dir} is refused by the memory-vault guards: ${s.refused}`, attempt],
        data: s,
      };
    }
    const findings = [`${s.fileCount} file(s) tracked across ${s.projectCount} project(s) at ${s.dir}`];
    if (s.dirty) {
      findings.push('vault working tree has uncommitted changes — a previous sync may have been '
        + 'interrupted; run `node scripts/memory-vault.mjs sync` again or inspect manually');
      return { status: 'fail', findings, data: s };
    }
    if (!s.lastCommit) {
      findings.push('vault initialized but never synced — run: node scripts/memory-vault.mjs sync');
      return { status: 'warn', findings, data: s };
    }
    findings.push(`last commit ${s.staleDays}d ago: ${s.lastCommit.sha.slice(0, 12)} "${s.lastCommit.subject}"`);

    // A vault without `* -text` restores whatever core.autocrlf feels like
    // rather than what was backed up. It looks perfectly healthy until the
    // day it is restored, so the check has to say so while there is still
    // another copy of the corpus to compare against.
    if (s.byteExact === false) {
      findings.push('vault has no .gitattributes disabling line-ending conversion — a checkout can '
        + 'rewrite LF-native stores to CRLF, so restored files would not be byte-identical to what '
        + 'was backed up; run: node scripts/memory-vault.mjs init');
      return { status: 'warn', findings, data: s };
    }

    // Attempts that keep doing no work, for a reason OTHER than the option.
    // The transient case is carried in the REASON ('locked'), not the outcome
    // ('skipped'), so it is the reason that has to earn the grace.
    if (s.lastAttemptOutcome && s.lastAttemptOutcome !== 'ran'
      && (s.lastAttemptReason !== 'locked' || s.consecutiveSkips >= MEMORY_VAULT_SKIP_RUN)) {
      findings.push(`${attempt}; ${s.consecutiveSkips} consecutive attempt(s) have done no work`);
      return { status: 'warn', findings, data: s };
    }

    if (s.staleDays !== null && s.staleDays > MEMORY_VAULT_STALE_DAYS) {
      // An old last COMMIT is not by itself an old backup. A vault whose
      // corpus has not changed commits nothing, and warning on that would
      // teach the operator to ignore this check. Now that every sync that
      // runs records lastSyncAt — including the ones that find nothing to do —
      // the two can finally be told apart.
      if (s.runDaysAgo !== null && s.runDaysAgo <= MEMORY_VAULT_STALE_DAYS) {
        findings.push(`no commit in ${s.staleDays}d, but a sync ran ${s.runDaysAgo}d ago and found `
          + 'nothing to commit — the corpus is simply unchanged');
        return { status: 'ok', findings, data: s };
      }
      findings.push(`stale — more than ${MEMORY_VAULT_STALE_DAYS}d since the last sync `
        + `(${s.runDaysAgo === null ? 'no successful run has ever been recorded' : `last real run ${s.runDaysAgo}d ago`}); `
        + 'confirm the locally scheduled calibration scout is still running '
        + '(it drives this on the daily cadence)');
      return { status: 'warn', findings, data: s };
    }
    return { status: 'ok', findings, data: s };
  },
};

// --- 15. resolved-model mismatch (SPAWNING RULE 3) ------------------------
// Rules 1 and 2 of the operator-approved SPAWNING RULE (2026-09-23) are
// enforced at spawn time in hooks/spawn-guard.mjs. Rule 3 — the model a
// spawn actually ran on must match what its definition's alias resolves to
// on the build that session ran — cannot be: the SPAWNED agent's own
// transcript does not exist until after the spawn is already approved. This
// check reads it back after the fact, bounded to a recent window (default
// 48h; see scripts/lib/model-mismatch.mjs for the correlation method and its
// known limits) so it stays fast enough for a routine audit pass.
const modelResolutionMismatch = {
  id: 'model-resolution-mismatch',
  title: 'Resolved model matches definition (SPAWNING RULE 3)',
  vendor: 'anthropic',
  fixable: false,
  async run(ctx) {
    let result;
    try {
      // Deliberately NOT derived from ctx.days (defaults to 7 for the other
      // checks) — a background grep over every project's transcripts took
      // over two minutes in practice, and this check exists to be safe to
      // run routinely, not to be a full-depth report. 48h fixed, regardless
      // of --days.
      result = await scanModelMismatches({ hours: 48 });
    } catch (e) {
      return { status: 'skip', findings: [`mismatch scan failed: ${e.message}`] };
    }
    if (!result.matched && !result.mismatches.length && !result.notRead) {
      return {
        status: 'skip',
        findings: ['no correlated spawn/transcript pairs in the scan window — nothing to compare'],
        data: result,
      };
    }
    const findings = result.mismatches.map((m) => (m.kind === 'alias_mismatch'
      ? `${m.session_id} @ ${m.at}: requested "${m.requested}" (${m.requestedAlias}) but ran on ` +
        `"${m.actual}" (${m.actualAlias}) — session build ${m.buildVersion || 'unknown'} — ${m.file}`
      : `${m.session_id} @ ${m.at}: requested "${m.requested}" resolved to a SUPERSEDED generation ` +
        `"${m.actual}" (${m.supersededBy}) — session build ${m.buildVersion || 'unknown'}` +
        `${m.belowFloor ? ' (below the alias-resolution floor: expected, but confirms the hazard is live)' : ' (at/above the floor: unexpected unless the plan keeps the previous default)'} — ${m.file}`));
    findings.push(`${result.matched} spawn/transcript pair(s) correlated, ${result.unmatched} spawn row(s) had no matching transcript within tolerance`);
    if (result.apiReviewRunner) findings.push(`${result.apiReviewRunner} API review(s) ran through the haiku runner, as intended`);
    if (result.scope?.sentence) findings.push(`scan ${result.scope.sentence}: some recent activity may be uncounted`);
    if (result.timeCut) findings.push('scan stopped at the time limit: some recent activity may be uncounted');
    if (result.notRead) findings.push(`spawn log: ${result.notRead}`);
    // 0.36.22: a spawn log that could not be read is a check that saw nothing: warn, never ok (or a quiet skip).
    return { status: result.mismatches.length || result.notRead ? 'warn' : 'ok', findings, data: result };
  },
};

// --- 16. cache-ttl: would a 1h subagent prompt-cache TTL save or cost -------
//
// Read-only, informational — never fail/warn on the FINDING itself (a
// negative or positive delta is a fact about the operator's own traffic, not
// a hygiene problem). Only the check's own ability to run is graded: skip
// with nothing to analyse, warn if the transcript walk was truncated by the
// file/byte cap (the numbers may be undercounted), otherwise ok.
//
// Uses its OWN default window (30 days — this is a monthly-usage question,
// not the audit's general 7-day hygiene default) unless the caller explicitly
// passed --days, in which case that value is honoured through --only cache-ttl too.
const cacheTtlCheck = {
  id: 'cache-ttl',
  title: 'Subagent prompt-cache TTL: would 1h save or cost usage',
  vendor: 'anthropic',
  fixable: false,
  async run(ctx) {
    const days = ctx.daysExplicit ? ctx.days : 30;
    let result;
    try {
      result = await computeCacheTtl({ days, transcriptsRoot: cacheTtlTranscriptsRoot() });
    } catch (e) {
      return { status: 'skip', findings: [`cache-ttl analysis failed: ${e.message}`] };
    }
    if (result.subagentRequestsScanned === 0) {
      return { status: 'skip', findings: [`no priced subagent requests in the last ${days}d`], data: result };
    }
    const findings = [
      `${result.subagentRequestsScanned} subagent requests over ${days}d — `
        + `write ${result.totals.writeMTok.toFixed(3)} MTok, converted ${result.totals.convMTok.toFixed(3)} MTok `
        + `(${result.totals.convOverWritePct.toFixed(1)}% of write) in the 5-60min band `
        + `(${result.totals.band560Requests} requests)`,
      `cost today $${result.totals.costToday.toFixed(2)} -> with 1h $${result.totals.cost1h.toFixed(2)} `
        + `delta ${cacheTtlFmtDelta(result.totals.deltaPct)}`,
      // Always shown, regardless of which verdict branch fired: per-tier
      // observed rewrite share vs. the share required to break even.
      `break-even per tier: ${result.breakEvenByTier.map((b) => `${b.alias} obs=${b.observedPct.toFixed(1)}% `
        + `be=${b.breakEvenPct.toFixed(1)}%`).join(', ')}`,
      `verdict: ${result.verdict}${result.verdictBasis ? ` ${result.verdictBasis}` : ''}`,
      result.experimentProjects.included
        ? 'experiment projects included'
        : `${result.experimentProjects.excludedProjects} experiment project(s) excluded from every total `
          + '(bench / system-temp-dir projects; cache-ttl.mjs --include-experiments counts them)',
    ];
    if (result.causes.counts.compaction) {
      findings.push(`${result.causes.counts.compaction} request(s) followed a compaction (any band) — `
        + 'converted tokens forced to 0 for those, since compaction rewrites regardless of TTL');
    }
    if (result.unknownModels.length) {
      findings.push(`${result.unknownModels.length} unknown model(s) excluded from every total: `
        + `${result.unknownModels.map((u) => u.model).join(', ')}`);
    }
    if (result.subagentsAlreadyWriting1h) {
      findings.push(alreadyWriting1hNote(result.subagentWrite1hMTok));
    }
    // The whole window is read. The scope sentence appears only when a caller's cap left files out (computeCacheTtl takes
    // maxFiles and maxBytes); that alone is not a warning. A file that could not be read is: it is named, and the result warns.
    if (result.scope && result.scope.sentence) findings.push(`transcripts ${result.scope.sentence}: numbers rest on the newest files only`);
    if (result.notRead && result.notRead.files > 0) findings.push(result.notRead.sentence);
    return { status: result.notRead && result.notRead.files > 0 ? 'warn' : 'ok', findings, data: result };
  },
};

// --- 17. cache-advisor: the break-even auto-compact window --------------------
//
// Replays the operator's own transcripts under every candidate auto-compact
// window (scripts/lib/cache-advisor.mjs has the method) and compares the
// cheapest single value for their model mix with what they have set (or the
// per-model defaults when unset). Advice only: this never writes a setting.
// Graded 'warn' when the window in effect costs more than 5% above the
// cheapest value (outside the 5% band), or when a configured value is one
// Claude Code silently ignores; otherwise 'ok'; 'skip' with nothing to
// replay. Reading is bounded by a time budget (option cache_advisor_max_ms,
// default 20 s) and goes newest file first; a run cut short says it is
// partial, says what it covers instead of "over 30d", and never replaces a
// saved full-read summary. Same 30-day default window as cache-ttl unless
// --days is given. Saves a small summary (numbers and model ids) for
// /ac recommend.
const cacheAdvisorCheck = {
  id: 'cache-advisor',
  title: 'Auto-compact window: break-even per model and for your model mix',
  vendor: 'anthropic',
  fixable: false,
  async run(ctx) {
    const days = ctx.daysExplicit ? ctx.days : 30;
    const maxMs = Number(opt('cache_advisor_max_ms', 20000)) || 20000;
    let a;
    try {
      a = await runCacheAdvisor({ days, maxMs });
    } catch (e) {
      return { status: 'skip', findings: [`cache-advisor failed: ${e.message}`] };
    }
    // A partial (time-budgeted) read never replaces a saved full-read summary.
    let saved = null;
    try { saved = saveAdvisorSummary(a); } catch { /* fail open: the finding still stands */ }
    const K = (x) => `${Math.round(x / 1000)}K`;
    const span = spanPhrase(a.coverage);
    const findings = [];
    if (a.coverage?.truncated) {
      findings.push(`PARTIAL READ: ${a.coverage.filesRead} of ${a.coverage.filesFound} transcripts in the ${Math.round(maxMs / 1000)}s budget, newest first — `
        + `complete only for the newest ${a.coverage.completeDays.toFixed(1)}d, so the model mix leans to recent work; `
        + `${saved ? 'saved as a partial summary' : 'the saved full-read summary was kept'}. For the full ${days}d run node scripts/cache-advisor.mjs`);
    }
    const ignored = ignoredWindowLines(a.configured);
    for (const line of ignored) findings.push(`WARNING: ${line}`);
    if (a.configured?.autoCompactDisabled) findings.push(`WARNING: auto-compact is disabled (${a.configured.autoCompactDisabled})`);
    for (const e of a.models) {
      if (e.status === 'ok') {
        findings.push(`${e.model}: optimum ${K(e.optimum.window)} (compacts at ${K(e.optimum.threshold)}; within 5%: ${K(e.band5[0])}-${K(e.band5[1])}; `
          + `saves $${(e.savingVsDefault?.usd ?? 0).toFixed(2)} at API list price vs unset (compacts at ${K(e.defaultCompactAt)}) ${span})`);
      } else {
        findings.push(`${e.model}: ${e.status}${e.reason ? ` (${e.reason})` : ''}`);
      }
    }
    const g = a.global;
    if (!g?.optimum) {
      findings.push('no model had enough data to recommend a window');
      return { status: ignored.length ? 'warn' : 'skip', findings, data: a };
    }
    const forms = g.toType;
    findings.push(`one setting for this model mix: ${K(g.optimum.window)} (within 5%: ${K(g.band5[0])}-${K(g.band5[1])}) — type ${forms.command}, or "autoCompactWindow": ${forms.settingsValue} (an integer) in settings.json`);
    for (const b of g.optimum.belowFloor || []) {
      findings.push(`WARNING: at ${K(g.optimum.window)}, ${b.model} compacts about every ${b.turnsPerCompaction.toFixed(1)} turns (below the ${a.minTurnsPerCompaction}-turn floor the mix meets${b.atCap ? '; at its context-window cap, no setting helps' : ''})`);
    }
    if (g.noRework?.optimum) findings.push(`rework off: ${K(g.noRework.optimum.window)} (within 5%: ${K(g.noRework.band5[0])}-${K(g.noRework.band5[1])})`);
    const inEffect = g.configured || g.atDefault;
    const label = g.configured ? `in effect ${K(g.configured.window)} (${a.configured.source})` : 'unset (each model\'s default)';
    const extra = inEffect ? inEffect.usd - g.optimum.usd : 0;
    findings.push(`${label}: $${extra.toFixed(2)} more than the cheapest at API list price ${span} — advice only; nothing was changed`);
    const outside = inEffect && inEffect.usd > g.optimum.usd * 1.05;
    return { status: outside || ignored.length ? 'warn' : 'ok', findings, data: a };
  },
};

export const CHECKS = [
  memoryIndex,
  instructionBudget,
  agentDefs,
  harnessDrift,
  guardCanary,
  brevityCanary,
  spawnAudit,
  pluginManifests,
  routingDoc,
  memoryIndexCeiling,
  memoryStoreForks,
  memoryNearDuplicates,
  telemetryCoverageCheck,
  memoryVaultDrift,
  modelResolutionMismatch,
  cacheTtlCheck,
  cacheAdvisorCheck,
];
