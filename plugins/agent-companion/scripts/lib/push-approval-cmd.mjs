// plugins/agent-companion/scripts/lib/push-approval-cmd.mjs: `resource-queue.mjs push-light`, which writes, lists and removes the
// `pushGate.repos` entries. The check that reads them is hooks/lib/push-approval.mjs.
//
//   push-light <repo folder> <file> [<file>...]   approve: record a fingerprint of each file you read
//   push-light --list
//   push-light --remove <repo folder>
//
// Only the user's rules file is touched, and only its pushGate.repos part. A file that is not valid JSON is never written.

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { userRulesPath } from './resource-rules.mjs';
import { gitPrePushHook } from '../../hooks/lib/resource-gate.mjs';
import { withFileLock } from '../../hooks/lib/file-lock.mjs';
import { APPROVED_CLASS, fileKey, fingerprint, keyPath, repoKey } from '../../hooks/lib/push-approval.mjs';

export const PUSH_LIGHT_USAGE = [
  'usage: resource-queue.mjs push-light <repo folder> <file> [<file>...]   approve a repository: name the pre-push hook and every script it runs that you read',
  '       (file paths count from the repository folder, then from the current folder; each must lie inside the repository and outside its linked worktrees)',
  '       resource-queue.mjs push-light --list',
  '       resource-queue.mjs push-light --remove <repo folder>',
].join('\n');

const slash = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '');
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

/** { data, file } for the user's rules file: {} when it does not exist; throws a plain message when it is damaged. */
function readRules(file) {
  if (!existsSync(file)) return {};
  let data;
  try { data = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new Error(`${file} is not valid JSON (${e.message}); fix it first, nothing was written`); }
  if (!isObj(data)) throw new Error(`${file} does not hold a JSON object; fix it first, nothing was written`);
  if (data.pushGate !== undefined && !isObj(data.pushGate)) throw new Error(`${file}: "pushGate" is not an object; fix it first, nothing was written`);
  if (data.pushGate?.repos !== undefined && !isObj(data.pushGate.repos)) throw new Error(`${file}: "pushGate.repos" is not an object; fix it first, nothing was written`);
  return data;
}

function writeRules(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
    // On Windows a reader holding the target open for an instant makes the replace fail: a few quick retries.
    for (let i = 0; ; i += 1) {
      try { renameSync(tmp, file); break; } catch (e) {
        if (i >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
      }
    }
  } catch (e) { try { unlinkSync(tmp); } catch { /* none */ } throw e; }
}

/** Runs fn with the rules file's lock held, so two approvals at once cannot drop one entry. */
const locked = (file, fn) => { mkdirSync(dirname(file), { recursive: true }); return withFileLock(`${file}.lock`, fn, { waitMs: 10000, staleMs: 30000, failOpen: false }); };
const ctxFor = (cwd, env) => ({ cwd, env, exists: existsSync, read: (f) => readFileSync(f, 'utf8') });
const keyOf = (repos, repo) => Object.keys(repos).find((k) => repoKey(k) === repoKey(repo));

/** Runs the subcommand; returns the exit code. */
export function pushLightCommand(args, { env = process.env, out, err, cwd = process.cwd() }) {
  try {
    const file = userRulesPath(env);
    if (args[0] === '--list') {
      if (args.length > 1) throw new Error('--list takes no argument');
      const repos = readRules(file).pushGate?.repos ?? {};
      const names = Object.keys(repos);
      if (!names.length) out('no repository is approved for push-light');
      for (const n of names) {
        const e = repos[n];
        out(isObj(e) && isObj(e.files) ? `${n}: ${e.class ?? '?'}, ${Object.keys(e.files).length} file(s): ${Object.keys(e.files).join(', ')}` : `${n}: damaged entry (approve again or --remove)`);
      }
      return 0;
    }
    if (args[0] === '--remove') {
      if (args.length !== 2) throw new Error('--remove needs one repository folder');
      return locked(file, () => {
        const data = readRules(file);
        const name = keyOf(data.pushGate?.repos ?? {}, resolve(cwd, args[1]));
        if (name === undefined) { err(`push-light: ${slash(resolve(cwd, args[1]))} has no entry`); return 1; }
        delete data.pushGate.repos[name];
        writeRules(file, data);
        out(`removed ${name}: its pushes take the end-to-end slot again`);
        return 0;
      });
    }
    if (args.length < 2 || args[0].startsWith('--')) throw new Error('give a repository folder and at least the pre-push hook file');
    const repo = resolve(cwd, args[0]);
    const dotGit = join(repo, '.git');
    if (!existsSync(dotGit)) throw new Error(`${slash(repo)} is not the main checkout of a git repository (no .git)`);
    if (!statSync(dotGit).isDirectory()) throw new Error(`${slash(repo)} is a linked worktree; name the main checkout folder (its worktrees follow the entry)`);
    if (existsSync(join(repo, '.gitmodules'))) throw new Error(`${slash(repo)} has submodules (.gitmodules); a push may run their hooks, so it cannot be approved`);
    const hook = gitPrePushHook(ctxFor(repo, env), repo);
    if (!hook) throw new Error(`git reports no pre-push hook in ${slash(repo)} (or could not be asked); nothing to approve`);
    const where = { base: repo, repo };
    const hookKey = fileKey(hook.hookFile, where);
    if (!hookKey) throw new Error(`the pre-push hook git would run (${slash(hook.hookFile)}) lies outside the repository; it cannot be approved`);
    const files = {};
    for (const f of args.slice(1)) {
      const inRepo = resolve(repo, f);
      const fromHere = resolve(cwd, f);
      const abs = existsSync(inRepo) || !existsSync(fromHere) ? inRepo : fromHere;
      const key = fileKey(abs, where);
      if (!key) throw new Error(`${slash(abs)} lies outside the repository (looked at ${slash(inRepo)} first, then from ${slash(cwd)})`);
      // a `.git` file or folder between the repository root and the file: a linked worktree's copy (or the git dir itself, which only `.git/hooks/...` may use)
      const parts = relative(repo, abs).split(sep);
      for (let n = 1; n < parts.length; n += 1) {
        if (existsSync(join(repo, ...parts.slice(0, n), '.git'))) throw new Error(`${slash(abs)} lies inside a linked worktree of the repository; name the file as it is in ${slash(repo)}`);
      }
      try { files[key] = fingerprint(keyPath(key, where)); } catch (e) { throw new Error(`cannot read ${key} (${e.message})`); }
    }
    if (!(hookKey in files)) throw new Error(`git would run ${hookKey} for a push from ${slash(repo)}, and it is not among your files; add it`);
    locked(file, () => {
      const data = readRules(file);
      data.pushGate = data.pushGate ?? {};
      data.pushGate.repos = data.pushGate.repos ?? {};
      const old = keyOf(data.pushGate.repos, repo);
      if (old !== undefined) delete data.pushGate.repos[old];
      data.pushGate.repos[slash(repo)] = { class: APPROVED_CLASS, files };
      writeRules(file, data);
    });
    out(`approved ${slash(repo)} as ${APPROVED_CLASS}: hook ${hookKey}; ${Object.keys(files).length} file(s) fingerprinted (${Object.keys(files).join(', ')})`);
    out(`written to ${file}. A change to any of these files, or to the hook git runs, puts its pushes back on the end-to-end slot.`);
    return 0;
  } catch (e) {
    err(`push-light: ${e.message}`);
    err(PUSH_LIGHT_USAGE);
    return 2;
  }
}
