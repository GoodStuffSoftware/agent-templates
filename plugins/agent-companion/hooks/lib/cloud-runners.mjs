// Cloud test runners: the private registry of claude.ai cloud-session runners, read by the
// `cloud-test-runners` standing-rules gate (per repo, via cloudRunnerForCwd / briefNamesRunnerRepo / cloudTestLineWithRunner)
// and by the resource queue's wait hint.
//
// The registry is the operator's own file, <state root>/config/cloud-test-runners.json (path resolved like every
// other config file, so AGENT_COMPANION_STATE_DIR moves it):
//   {"repos": {"<owner>/<repo>": {"suites": {"<suite>": {"triggers": [{"account": "...", "id": "trig_..."}]}}}}}
// It is untrusted input: a missing, empty, corrupt or oddly shaped file reads as "no runners", never a throw.
// Only the existence of a trigger with a non-empty string id is checked here; the runner script owns the rest.

import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { configFilePath } from './context.mjs';

export const RUNNER_REGISTRY_FILE = 'cloud-test-runners.json';

// { "owner/repo": true } for every repo with at least one trigger, or null when the file is absent or unusable.
export function registeredRepos() {
  let doc;
  try {
    doc = JSON.parse(readFileSync(configFilePath(RUNNER_REGISTRY_FILE), 'utf8'));
  } catch { return null; }
  const out = new Map();
  try {
    const repos = doc && typeof doc === 'object' && !Array.isArray(doc) ? doc.repos : null;
    if (!repos || typeof repos !== 'object' || Array.isArray(repos)) return null;
    for (const [slug, repo] of Object.entries(repos)) {
      const suites = repo && typeof repo === 'object' ? repo.suites : null;
      if (!suites || typeof suites !== 'object' || Array.isArray(suites)) continue;
      for (const suite of Object.values(suites)) {
        const triggers = suite && typeof suite === 'object' ? suite.triggers : null;
        if (Array.isArray(triggers) && triggers.some((t) => t && typeof t === 'object' && typeof t.id === 'string' && t.id.trim())) {
          out.set(slug.trim().toLowerCase(), true);
          break;
        }
      }
    }
  } catch { return null; }
  return out.size ? out : null;
}

// Does the registry parse and list at least one trigger? Serves the budget worst case and the queue's wait hint;
// the rules gate is per repo (cloudRunnerForCwd and the two text checks below).
export function cloudRunnersRegistered() {
  return registeredRepos() !== null;
}

// "owner/repo" from an origin url (https, ssh://, or scp-style git@host:owner/repo), or null.
export function repoSlugFromUrl(url) {
  const m = /[:/]([^/:\s]+)\/([^/\s]+?)(?:\.git)?\/*$/.exec(String(url ?? '').trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

// ---- the repo of a working directory, by file reads only (no git process) ------------------------------------------
// Walk up from `cwd` to the first `.git`. A directory is the repo's own git dir. A FILE (a worktree) says
// "gitdir: <main>/.git/worktrees/<name>"; that dir's `commondir` file points at the shared git dir, which holds `config`.
// The slug comes from `[remote "origin"] url`, the remote `cloud-test.mjs lookup` reads too.
// Limits: `include`/`includeIf` config, `url.<base>.insteadOf` rewrites and a repo whose origin is not named "origin" are not
// seen; a cwd that is not inside a checkout (or a path that cannot be read) resolves to null, and the gate stays closed.
function readText(p) { try { return readFileSync(p, 'utf8'); } catch { return null; } }

function gitDirOf(cwd) {
  let dir = resolve(String(cwd));
  for (let i = 0; i < 64; i++) {
    const dotGit = join(dir, '.git');
    let st = null;
    try { st = statSync(dotGit); } catch { /* none here */ }
    if (st && st.isDirectory()) return dotGit;
    if (st && st.isFile()) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(readText(dotGit) || '');
      return m ? resolve(dir, m[1]) : null;
    }
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

function originUrl(configText) {
  let inOrigin = false;
  for (const raw of configText.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) { inOrigin = /^\[remote\s+"origin"\]/i.test(line); continue; }
    if (!inOrigin) continue;
    const m = /^url\s*=\s*(.+)$/i.exec(line);
    if (m) return m[1].trim().replace(/^"(.*)"$/, '$1');
  }
  return null;
}

// "owner/repo" of the checkout containing `cwd` (a worktree counts as its repo), or null.
export function repoSlugForCwd(cwd) {
  try {
    if (typeof cwd !== 'string' || !cwd.trim() || !isAbsolute(cwd.trim())) return null;
    const gd = gitDirOf(cwd.trim());
    if (!gd) return null;
    const common = readText(join(gd, 'commondir'));
    const shared = common && common.trim() ? resolve(gd, common.trim()) : gd;
    const cfg = readText(join(shared, 'config'));
    return cfg ? repoSlugFromUrl(originUrl(cfg)) : null;
  } catch { return null; }
}

// The per-repo gate: true only when the registry lists a runner for the repo `cwd` belongs to.
export function cloudRunnerForCwd(cwd) {
  try {
    const repos = registeredRepos();
    if (!repos) return false;
    const slug = repoSlugForCwd(cwd);
    return !!slug && repos.has(slug.toLowerCase());
  } catch { return false; }
}

// For a spawn whose hook cwd is outside every registered repo: does the brief name a registered repo, by its "owner/repo"
// slug or by a path segment equal to the repo name? Only registered names match, so a repo with no runner never opens it.
// One regex per registered repo over text the hook already holds; no I/O beyond the registry read.
const esc = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function briefNamesRunnerRepo(text) {
  try {
    if (typeof text !== 'string' || !text) return false;
    const repos = registeredRepos();
    if (!repos) return false;
    for (const slug of repos.keys()) {
      const name = slug.split('/').pop();
      if (!name) continue;
      if (new RegExp(`(?:^|[^\\w.-])${esc(slug)}(?![\\w.-])`, 'i').test(text)) return true;
      if (new RegExp(`[\\\\/]${esc(name)}(?:[\\\\/]|(?![\\w.-]))`, 'i').test(text)) return true;
    }
    return false;
  } catch { return false; }
}

// A worker's "CLOUD-TEST: <branch> <sha40>" line in `text`, while any runner is registered: the lead needs the handling
// rule even when its own cwd is outside every registered repo.
export function cloudTestLineWithRunner(text) {
  try {
    if (typeof text !== 'string' || !/CLOUD-TEST:/.test(text)) return false;
    return /\bCLOUD-TEST:\s+\S+\s+[0-9a-f]{40}\b/.test(text) && cloudRunnersRegistered();
  } catch { return false; }
}

function git(cwd, args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch { return ''; }
}

// The queue's one-line suggestion for the job whose working directory is `cwd`, or null. No registry: no git call.
export function cloudQueueHint(cwd, waitedMs) {
  try {
    const repos = registeredRepos();
    if (!repos) return null;
    const slug = repoSlugFromUrl(git(cwd, ['remote', 'get-url', 'origin']));
    if (!slug || !repos.has(slug.toLowerCase())) return null;
    const sha = git(cwd, ['rev-parse', 'HEAD']);
    if (!/^[0-9a-f]{40}$/.test(sha)) return null;
    const head = git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const branch = head && head !== 'HEAD' ? head : '<branch>';
    return `resource-queue: waited ${Math.max(1, Math.round(waitedMs / 60000))} min; ${slug} has a cloud test runner. If this job is the full regression test, commit, push and tell your lead the branch needs a full test: CLOUD-TEST: ${branch} ${sha}`;
  } catch { return null; }
}
