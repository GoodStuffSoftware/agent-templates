// A throwaway repository on branch feat/x for tests of the stopped worker's git rules. No commit needed, no user git config read.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const slash = (p) => p.replace(/\\/g, '/');
const empty = join(mkdtempSync(join(tmpdir(), `ac-test-${process.pid}-gitcfg-`)), 'gitconfig');
writeFileSync(empty, '');
process.env.GIT_CONFIG_GLOBAL = empty;
process.env.GIT_CONFIG_NOSYSTEM = '1';
// A loaded runner can take longer than the hook's own git limits; hook children inherit this.
process.env.AC_GIT_SCOPE_TIMEOUT_MS = '60000';
const made = [join(empty, '..')];
process.on('exit', () => { for (const d of made) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ } } });

export function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, windowsHide: true, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

export function initRepo(dir, branch = 'feat/x') {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', branch);
  return slash(dir);
}

export function tempRepo(branch = 'feat/x') {
  const root = mkdtempSync(join(tmpdir(), `ac-test-${process.pid}-git-`));
  made.push(root);
  return initRepo(join(root, 'repo'), branch);
}
