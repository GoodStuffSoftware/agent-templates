#!/usr/bin/env node
// cloud-test.mjs: local tooling for running a repo's heavy test suite in a claude.ai cloud session.
//
//   wait <repo-dir> <branch> <sha40> --suite <name> [--timeout-min N] [--interval-s N] [--any]
//       Waits for the runner's result commit ON the tested branch: .cloud-test/<B>--<S>.json at the tip of origin/<branch>,
//       B = branch with "/" -> "_", S = suite with every char outside [A-Za-z0-9._-] replaced by "-".
//       Accepts only a result whose sha is the requested sha (and fresh, unless --any); a result for another sha is ignored.
//       Exit: 0 checkout, install and test all exited 0; 1 otherwise; 2 timeout; 3 bad args.
//       Never reads or writes FETCH_HEAD, never creates or moves a local ref, never touches the work tree.
//   body --repo <github url> --env <environment id> --suite <name> --install <cmd> --test <cmd> [--model haiku] [--name <text>]
//       Prints the JSON body for RemoteTrigger `create` (a runner task that fires only on demand).
//   register --repo <owner/repo or url> --suite <name> --trigger <trig_...> --account <account uuid or label>
//       Records the trigger in the private registry config/cloud-test-runners.json (state root).
//   lookup <repo-dir | owner/repo> [--suite <name>] [--json]
//       Lists the registered runner triggers; exit 0 found, 4 none.
// Exit 3 = bad arguments or a refused value on every subcommand.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { configFilePath } from '../hooks/lib/context.mjs';

const REGISTRY_NAME = 'cloud-test-runners.json';
const PROMPT_FILE = join(import.meta.dirname, 'cloud-test-runner-prompt.txt');
const FAR_FUTURE = '2030-01-02T12:00:00Z';
const GIT_TIMEOUT_MS = 60000;
// No git call may prompt for credentials or hang past its timeout (a hung call would ignore --timeout-min).
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
const MIN_INTERVAL_S = Number(process.env.CLOUD_TEST_MIN_INTERVAL_S ?? 5);

const die = (msg, code = 3) => { console.error(msg); process.exit(code); };

// ---- argument parsing -------------------------------------------------------------------------------------------
function parse(argv, valueFlags, boolFlags = []) {
  const pos = [];
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (valueFlags.includes(a)) {
      if (i + 1 >= argv.length) die(`missing value for ${a}`);
      opt[a.slice(2)] = argv[++i];
    } else if (boolFlags.includes(a)) opt[a.slice(2)] = true;
    else if (a.startsWith('--')) die(`unknown option ${a}`);
    else pos.push(a);
  }
  return { pos, opt };
}

// owner/repo from owner/repo, https, ssh (scp form or ssh://) with or without .git; null when not GitHub-shaped.
// The key in `repos` that names the same repository as slug, ignoring case (GitHub slugs are case-insensitive); null when none.
function findRepoKey(repos, slug) {
  if (!repos) return null;
  if (Object.hasOwn(repos, slug)) return slug;
  const lower = slug.toLowerCase();
  return Object.keys(repos).find((k) => k.toLowerCase() === lower) ?? null;
}

function normalizeRepo(s) {
  const t = String(s || '').trim();
  const m = t.match(/^(?:(?:https?:\/\/(?:[^/@]+@)?github\.com\/)|(?:git@github\.com:)|(?:ssh:\/\/git@github\.com\/))?([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

const SUITE_RE = /^[A-Za-z0-9._-]{1,60}$/;

// ---- wait -------------------------------------------------------------------------------------------------------
async function cmdWait(argv) {
  const startedAt = Date.now();
  const USAGE = 'usage: cloud-test.mjs wait <repo-dir> <branch> <sha40> --suite <name> [--timeout-min N] [--interval-s N] [--any]';
  const args = argv;
  const pos = [];
  let timeoutMin = 20, intervalS = 30, any = false, suite = '';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--timeout-min') timeoutMin = Number(args[++i]);
    else if (args[i] === '--interval-s') intervalS = Number(args[++i]);
    else if (args[i] === '--any') any = true;
    else if (args[i] === '--suite') suite = args[++i] || '';
    else pos.push(args[i]);
  }
  if (pos.length !== 3 || !suite || !Number.isFinite(timeoutMin) || timeoutMin <= 0 || !Number.isFinite(intervalS) || intervalS <= 0) die(USAGE);
  intervalS = Math.max(intervalS, MIN_INTERVAL_S);
  const [repo, branch, sha] = pos;
  if (!SUITE_RE.test(suite)) die(`wait: --suite must be 1-60 characters of letters, digits, . _ -\n${USAGE}`);
  if (!/^[0-9a-f]{40}$/.test(sha) || !/^[A-Za-z0-9._/-]{1,200}$/.test(branch)) die(USAGE);

  const runId = `${branch.replaceAll('/', '_')}--${suite.replace(/[^A-Za-z0-9._-]/g, '-')}`;
  const file = `.cloud-test/${runId}.json`;
  const ref = `refs/heads/${branch}`;
  const deadline = startedAt + timeoutMin * 60000;
  const git = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: Math.max(1000, Math.min(GIT_TIMEOUT_MS, deadline - Date.now())), env: GIT_ENV });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const stamp = () => new Date().toISOString();

  let lastOid = null;
  let warned = false;
  const warn = (what, r) => {
    if (warned) return;
    warned = true;
    console.error(`[${stamp()}] ${what} failed (${r.error ? r.error.message : `exit ${r.status}`}${r.stderr ? `: ${r.stderr.trim().split('\n')[0]}` : ''}); will keep trying until the timeout`);
  };
  for (;;) {
    const ls = git('ls-remote', 'origin', ref);
    if (ls.status !== 0) warn('git ls-remote origin', ls);
    else {
      // exact ref name: ls-remote matches patterns as a tail, so refs/heads/<x>/<branch> could also be listed
      const line = ls.stdout.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).find((p) => p[1] === ref);
      const oid = (line && /^[0-9a-f]{40}$/.test(line[0])) ? line[0] : null;
      if (oid && oid !== lastOid) {
        const f = git('fetch', '-q', '--no-write-fetch-head', '--refmap=', 'origin', oid);
        if (f.status !== 0) warn('git fetch origin', f);
        else {
          const show = git('show', `${oid}:${file}`);
          // Judged: this tip is not looked at again. A failed fetch leaves lastOid alone so the next poll retries it.
          lastOid = oid;
          warned = false;
          if (show.status === 0) {
            let j = null;
            try { j = JSON.parse(show.stdout); } catch { /* treat as not ready */ }
            if (j && j.sha === sha) {
              const t = Date.parse(j.startedAt);
              if (any || (Number.isFinite(t) && t >= startedAt - 5 * 60000)) {
                console.log(`[${stamp()}] found ${runId} at result commit ${oid}`);
                console.log(JSON.stringify(j, null, 2));
                console.log(`result commit: ${oid}. Tell the worker to merge it into ${branch} before its next push (git pull --no-rebase, or git fetch origin ${branch} and git merge origin/${branch}).`);
                process.exit(j.checkoutExit === 0 && j.installExit === 0 && j.exitCode === 0 ? 0 : 1);
              }
            }
          }
        }
      } else warned = false;
    }
    if (Date.now() + intervalS * 1000 > deadline) {
      console.log(`[${stamp()}] timeout after ${timeoutMin} min waiting for ${runId}`);
      process.exit(2);
    }
    await sleep(intervalS * 1000);
  }
}

// ---- body -------------------------------------------------------------------------------------------------------
function cmdBody(argv) {
  const { opt } = parse(argv, ['--repo', '--env', '--suite', '--install', '--test', '--model', '--name']);
  for (const k of ['repo', 'env', 'suite', 'install', 'test']) if (!opt[k]) die(`body: --${k} is required`);
  const slug = normalizeRepo(opt.repo);
  if (!slug) die('body: --repo must be a GitHub repository (owner/repo, https or ssh url)');
  for (const k of ['suite', 'install', 'test']) {
    if (/[\r\n]/.test(opt[k])) die(`body: --${k} must not contain a newline`);
  }
  if (!SUITE_RE.test(opt.suite)) die('body: --suite must be 1-60 characters of letters, digits, . _ -');
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(opt.env)) die('body: --env looks wrong (letters, digits, _ and - only)');
  const model = opt.model || 'haiku';
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(model)) die('body: --model looks wrong');
  const template = readFileSync(PROMPT_FILE, 'utf8');
  // The values sit inside bash single-quoted assignments in the template: a single quote becomes '\''. One regex pass, so a
  // value that contains __SUITE__ (or any __) is never substituted again.
  const q = (v) => v.replaceAll("'", "'\\''");
  const vals = { SUITE: q(opt.suite), INSTALL: q(opt.install), TEST: q(opt.test) };
  const prompt = template.replace(/__(SUITE|INSTALL|TEST)__/g, (_, k) => vals[k]);
  const body = {
    name: opt.name || `Cloud test runner: ${slug} ${opt.suite}`,
    run_once_at: FAR_FUTURE,
    enabled: true,
    clear_mcp_connections: true,
    job_config: {
      ccr: {
        environment_id: opt.env,
        session_context: {
          model,
          sources: [{ git_repository: { url: `https://github.com/${slug}` } }],
          allowed_tools: ['Bash', 'Read'],
        },
        events: [{
          data: {
            uuid: randomUUID(),
            session_id: '',
            type: 'user',
            parent_tool_use_id: null,
            message: { role: 'user', content: prompt },
          },
        }],
      },
    },
  };
  console.log(JSON.stringify(body, null, 2));
}

// ---- registry ---------------------------------------------------------------------------------------------------
function registryPath() { return configFilePath(REGISTRY_NAME); }

// Returns the parsed registry ({} shape guaranteed), or null when the file is absent; exits 3 when corrupt.
function readRegistry(path) {
  if (!existsSync(path)) return null;
  let j;
  try { j = JSON.parse(readFileSync(path, 'utf8')); } catch { die(`${path} is not valid JSON; refusing to use or overwrite it. Fix or remove it by hand.`); }
  if (!j || typeof j !== 'object' || Array.isArray(j) || (j.repos !== undefined && (!j.repos || typeof j.repos !== 'object' || Array.isArray(j.repos)))) {
    die(`${path} does not have the expected shape ({"repos": {...}}); refusing to use or overwrite it.`);
  }
  return j;
}

function cmdRegister(argv) {
  const { opt } = parse(argv, ['--repo', '--suite', '--trigger', '--account']);
  for (const k of ['repo', 'suite', 'trigger', 'account']) if (!opt[k]) die(`register: --${k} is required`);
  const slug = normalizeRepo(opt.repo);
  if (!slug) die('register: --repo must be owner/repo or a GitHub url');
  if (!SUITE_RE.test(opt.suite)) die('register: --suite must be 1-60 characters of letters, digits, . _ -');
  if (!/^trig_[A-Za-z0-9]+$/.test(opt.trigger)) die('register: --trigger must look like trig_...');
  if (!/^[A-Za-z0-9._@:-]{1,100}$/.test(opt.account)) die('register: --account must be an account uuid or short label');
  const path = registryPath();
  const reg = readRegistry(path) || {};
  if (!reg.repos) reg.repos = {};
  const key = findRepoKey(reg.repos, slug) ?? slug;
  const repoE = (reg.repos[key] && typeof reg.repos[key] === 'object') ? reg.repos[key] : (reg.repos[key] = {});
  if (!repoE.suites || typeof repoE.suites !== 'object') repoE.suites = {};
  const suiteE = (repoE.suites[opt.suite] && typeof repoE.suites[opt.suite] === 'object') ? repoE.suites[opt.suite] : (repoE.suites[opt.suite] = {});
  if (!Array.isArray(suiteE.triggers)) suiteE.triggers = [];
  const existing = suiteE.triggers.find((t) => t && t.account === opt.account);
  if (existing) existing.id = opt.trigger;
  else suiteE.triggers.push({ account: opt.account, id: opt.trigger });
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(reg, null, 2) + '\n');
    renameSync(tmp, path);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    die(`register: could not write ${path}: ${e.message}`, 1);
  }
  console.log(`registered ${slug} ${opt.suite} ${opt.trigger} (account ${opt.account}) in ${path}`);
}

function remoteSlug(dir) {
  const r = spawnSync('git', ['-C', dir, 'remote', 'get-url', 'origin'], { encoding: 'utf8', windowsHide: true, timeout: GIT_TIMEOUT_MS, env: GIT_ENV });
  if (r.status !== 0) return null;
  return normalizeRepo(r.stdout.trim());
}

function cmdLookup(argv) {
  const { pos, opt } = parse(argv, ['--suite'], ['--json']);
  if (pos.length !== 1) die('usage: cloud-test.mjs lookup <repo-dir | owner/repo> [--suite <name>] [--json]');
  let slug;
  let isDir = false;
  try { isDir = statSync(pos[0]).isDirectory(); } catch { /* not a dir */ }
  if (isDir) {
    slug = remoteSlug(pos[0]);
    if (!slug) die(`lookup: no usable origin remote in ${pos[0]}`);
  } else {
    slug = normalizeRepo(pos[0]);
    if (!slug) die('lookup: argument is neither a directory nor owner/repo');
  }
  const reg = readRegistry(registryPath());
  const key = reg ? findRepoKey(reg.repos, slug) : null;
  const suites = (key && reg.repos[key] && reg.repos[key].suites) || {};
  const out = {};
  for (const [name, s] of Object.entries(suites)) {
    if (opt.suite && name !== opt.suite) continue;
    const triggers = Array.isArray(s && s.triggers) ? s.triggers.filter((t) => t && t.id) : [];
    if (triggers.length) out[name] = triggers.map((t) => ({ account: t.account || '', id: t.id }));
  }
  if (!Object.keys(out).length) {
    console.log(opt.json ? JSON.stringify({ repo: slug, suites: {} }) : `no cloud test runner registered for ${slug}${opt.suite ? ` suite ${opt.suite}` : ''}`);
    process.exit(4);
  }
  if (opt.json) console.log(JSON.stringify({ repo: slug, suites: out }, null, 2));
  else for (const [name, ts] of Object.entries(out)) for (const t of ts) console.log(`${slug} ${name} ${t.id} account=${t.account}`);
}

// ---- main -------------------------------------------------------------------------------------------------------
const [cmd, ...rest] = process.argv.slice(2);
{
  if (cmd === 'wait') await cmdWait(rest);
  else if (cmd === 'body') cmdBody(rest);
  else if (cmd === 'register') cmdRegister(rest);
  else if (cmd === 'lookup') cmdLookup(rest);
  else die('usage: cloud-test.mjs wait|body|register|lookup ... (see the header of this file)');
}
