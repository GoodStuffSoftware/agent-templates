// Cloud test runners: the private registry of claude.ai cloud-session runners, read by the
// `cloud-test-runners` standing-rules gate and by the resource queue's wait hint.
//
// The registry is the operator's own file, <state root>/config/cloud-test-runners.json (path resolved like every
// other config file, so AGENT_COMPANION_STATE_DIR moves it):
//   {"repos": {"<owner>/<repo>": {"suites": {"<suite>": {"triggers": [{"account": "...", "id": "trig_..."}]}}}}}
// It is untrusted input: a missing, empty, corrupt or oddly shaped file reads as "no runners", never a throw.
// Only the existence of a trigger with a non-empty string id is checked here; the runner script owns the rest.

import { readFileSync } from 'node:fs';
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

// The gate: does the registry parse and list at least one trigger?
export function cloudRunnersRegistered() {
  return registeredRepos() !== null;
}

// "owner/repo" from an origin url (https, ssh://, or scp-style git@host:owner/repo), or null.
export function repoSlugFromUrl(url) {
  const m = /[:/]([^/:\s]+)\/([^/\s]+?)(?:\.git)?\/*$/.exec(String(url ?? '').trim());
  return m ? `${m[1]}/${m[2]}` : null;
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
