// Where a git command of a stopped worker would act, and where a push would land (0.36.30, used by handoff-limit.mjs).
// A worker's tree is its working folder, that folder's worktree, and every other worktree of the same repository.
// Local git only, never the network. Whatever cannot be read is refused by the caller, never assumed safe.

import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import * as path from 'node:path';

// One git call gets GIT_MS and all calls for one command share TOTAL_MS. The total stays under the hook handler's timeout (5 s in
// handlers.json): a handler stopped there gives no verdict and the command would run. AC_GIT_SCOPE_TIMEOUT_MS replaces both, so that
// tests on a loaded runner do not time out.
const GIT_MS = 3000;
const TOTAL_MS = 3500;

function gitRunner() {
  const set = Number(process.env.AC_GIT_SCOPE_TIMEOUT_MS);
  const each = set > 0 ? set : GIT_MS;
  const end = Date.now() + (set > 0 ? set : TOTAL_MS);
  return (cwd, args) => {
    const left = end - Date.now();
    return left >= 1 ? git(cwd, args, Math.min(each, Math.ceil(left))) : { status: null, stdout: '' };
  };
}

function git(cwd, args, timeout) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_NAMESPACE']) delete env[k];
  return spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout, killSignal: 'SIGKILL' });
}

// A drive or UNC working folder is read with Windows path rules, whatever the host says.
const flavour = (cwd) => (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(String(cwd || '')) ? path.win32 : path);

// Git Bash spells a drive as /c/...
const native = (p) => (process.platform === 'win32' ? p.replace(/^\/([a-z])(?=\/|$)/i, '$1:/') : p);

const existing = (dir, P) => {
  let cur = dir;
  while (!existsSync(cur) && P.dirname(cur) !== cur) cur = P.dirname(cur);
  return cur;
};

const hasDotGit = (dir, P) => {
  for (let cur = existing(dir, P); ; cur = P.dirname(cur)) {
    if (existsSync(P.join(cur, '.git'))) return true;
    if (P.dirname(cur) === cur) return false;
  }
};

// The path functions that follow the file system, in one path flavour.
function fsPaths(P) {
  // The real path of the nearest existing part, with the rest kept as written.
  const canon = (p) => {
    let cur = P.resolve(p);
    const rest = [];
    for (;;) {
      try { return P.join(realpathSync.native(cur), ...rest); } catch { /* not there: try the parent */ }
      const up = P.dirname(cur);
      if (up === cur) return P.resolve(p);
      rest.unshift(P.basename(cur));
      cur = up;
    }
  };
  // `..` taken after symlinks are followed, as the file system (and git -C) does it.
  const physical = (base, p) => {
    let cur = P.isAbsolute(p) ? '' : base;
    const parts = p.split(/[\\/]/);
    if (!cur) cur = `${parts.shift()}${P.sep}`;
    for (const part of parts) {
      if (part === '..') cur = P.dirname(canon(cur));
      else if (part && part !== '.') cur = P.join(cur, part);
    }
    return canon(cur);
  };
  const within = (child, parent) => {
    const r = P.relative(parent, child);
    return r === '' || (r !== '..' && !r.startsWith(`..${P.sep}`) && !P.isAbsolute(r));
  };
  return { canon, physical, within };
}

export function createScope(cwd) {
  const P = flavour(cwd);
  const { canon, physical, within } = fsPaths(P);
  const own = cwd && P.isAbsolute(cwd) ? canon(cwd) : null;
  const repos = new Map();
  const run = gitRunner();
  const repo = (dir) => {
    if (!repos.has(dir)) {
      const r = run(existing(dir, P), ['rev-parse', '--show-toplevel', '--git-common-dir']);
      const [top, common] = r.status === 0 ? r.stdout.split(/\r?\n/) : [];
      repos.set(dir, top && common ? { top: canon(top), common: canon(P.resolve(existing(dir, P), common)) } : null);
    }
    return repos.get(dir);
  };
  const inTree = (target) => {
    if (within(target, own)) return true;
    const mine = repo(own);
    if (!mine) return false;
    return within(target, mine.top) || repo(target)?.common === mine.common;
  };

  return {
    own,
    // The folders `cd <path>` or `git -C <path>` can end up in from `base`, or null when one of them is outside the tree.
    enter(base, dir) {
      if (!own) return null;
      if (dir === '') return [base];
      const p = native(dir);
      if (/^[A-Za-z]:(?![\\/])/.test(p)) return null;
      const found = [...new Set([canon(P.resolve(base, p)), physical(base, p)])];
      return found.every(inTree) ? found : null;
    },
    // A pathspec of `git add` or `git status` run in `base`: false when it leaves the tree. A link is added as itself, so its last
    // part is not followed.
    pathInside(base, spec) {
      if (!own) return false;
      const p = native(spec);
      if (/^[A-Za-z]:(?![\\/])/.test(p)) return false;
      const target = p.split(/[\\/]/).pop() === '..' ? physical(base, p) : P.join(physical(base, P.dirname(p)), P.basename(P.resolve(base, p)));
      return within(target, base) || inTree(target) || (!!repo(base) && within(target, repo(base).top));
    },
    // Why this push may not run in `dir`, or null. `ref` is the branch, HEAD, HEAD:<branch> or undefined.
    push(dir, remote, ref) {
      const info = pushInfo(dir, P, run);
      if (info === undefined) return 'the repository the push would run in cannot be read';
      const names = new Set(['main', 'master', 'head', ...(info ? info.protected : [])]);
      const refusedName = (dst) => {
        const name = dst.replace(/^(?:refs\/)?heads\//, '');
        return names.has(name.toLowerCase()) ? `git push to ${name.slice(0, 60)} is not allowed (main, master, the default branch or the merge target); push your own branch` : null;
      };
      if (ref && ref.startsWith('HEAD:')) return refusedName(ref.slice(5));
      const current = info && info.branch;
      const implicit = ref === undefined || ref === 'HEAD';
      if (implicit && !current) return 'the current branch cannot be read; name the branch: git push <remote> <branch>';
      const why = refusedName(implicit ? current : ref);
      if (why || !info) return why;
      // Without a :<destination> git's own settings choose it.
      const cfg = info.config;
      const src = implicit ? current : ref.replace(/^(?:refs\/)?heads\//, '');
      const r = remote || cfg(`branch.${current}.pushremote`) || cfg('remote.pushdefault') || cfg(`branch.${current}.remote`) || 'origin';
      const explicit = 'name the destination: git push <remote> HEAD:<branch>';
      if (cfg(`remote.${r}.push`) !== undefined || /^(?:true|yes|on|1)$/i.test(cfg(`remote.${r}.mirror`) || '')) return `this remote has its own push refspecs or is a mirror; ${explicit}`;
      const mode = (cfg('push.default') || '').toLowerCase();
      if (mode === 'matching' && ref === undefined) return `push.default is matching, which pushes every branch; ${explicit}`;
      if (mode === 'upstream' || mode === 'tracking') {
        const merge = cfg(`branch.${src}.merge`);
        if (merge) return refusedName(merge);
      }
      return null;
    },
  };
}

// null: no repository there. undefined: there is one and it cannot be read.
function pushInfo(dir, P, git) {
  if (!hasDotGit(dir, P)) return null;
  const at = existing(dir, P);
  const list = git(at, ['config', '--list', '-z']);
  const head = git(at, ['symbolic-ref', '--quiet', 'HEAD']);
  const remotes = git(at, ['for-each-ref', '--format=%(refname)%09%(symref)', 'refs/remotes/']);
  if (list.status !== 0 || (head.status !== 0 && head.status !== 1) || remotes.status !== 0) return undefined;
  const all = new Map();
  for (const entry of list.stdout.split('\0')) {
    const cut = entry.indexOf('\n');
    const key = cut < 0 ? entry : entry.slice(0, cut);
    if (!key) continue;
    if (!all.has(key)) all.set(key, []);
    all.get(key).push(cut < 0 ? 'true' : entry.slice(cut + 1));
  }
  const names = [];
  for (const line of remotes.stdout.split(/\r?\n/)) {
    const [ref, symref] = line.split('\t');
    if (!symref || !ref.endsWith('/HEAD')) continue;
    const prefix = ref.slice(0, -'HEAD'.length);
    if (symref.startsWith(prefix)) names.push(symref.slice(prefix.length));
  }
  // The merge target may be spelled as a branch, refs/heads/<b> or <remote>/<b>.
  for (const t of all.get('guard.mergetarget') || []) {
    const plain = t.replace(/^refs\/(?:heads\/|remotes\/[^/]+\/)/, '');
    names.push(plain);
    const slash = plain.indexOf('/');
    if (slash > 0 && all.has(`remote.${plain.slice(0, slash)}.url`)) names.push(plain.slice(slash + 1));
  }
  const ref = head.status === 0 ? head.stdout.trim() : '';
  return {
    protected: names.map((n) => n.toLowerCase()),
    branch: ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : '',
    config: (key) => all.get(key)?.at(-1),
  };
}
