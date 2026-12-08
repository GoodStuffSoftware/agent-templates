// code-index repos.mjs: discovery, identity, views, blob OIDs, exclusions and the freshness signal, on temp git repos.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as repos from '../scripts/lib/code-index/repos.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'ci-repos-')));
test.after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });

const G = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false'];
const git = (cwd, ...args) => execFileSync('git', [...G, ...args], { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (dir, rel, body) => { const p = join(dir, rel); mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, body); };

function makeRepo(name, files = { 'src/a.js': 'export const a = 1;\n' }) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  for (const [rel, body] of Object.entries(files)) put(dir, rel, body);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

test('originKey and repoKey: owner/name, folder fallback, collision suffix', () => {
  assert.equal(repos.originKey('https://example.invalid/Acme/Widget.git'), 'acme/widget');
  assert.equal(repos.originKey('git@example.invalid:Acme/Widget.git'), 'acme/widget');
  assert.equal(repos.originKey(''), '');
  assert.equal(repos.repoKey('', '/x/My-Proj', '/x/My-Proj/.git'), 'my-proj');
  const taken = new Set(['my-proj']);
  const k = repos.repoKey('', '/x/My-Proj', '/x/My-Proj/.git', taken);
  assert.match(k, /^my-proj-[0-9a-f]{4}$/);
});

test('hashId is stable, short and hides the raw path', () => {
  const h = repos.hashId(root);
  assert.match(h, /^[0-9a-f]{16}$/);
  assert.equal(h, repos.hashId(root));
  // A Windows path is the same with either separator; on POSIX a backslash is an ordinary file-name character, so only win32 folds it.
  if (process.platform === 'win32') assert.equal(h, repos.hashId(root.replace(/\//g, '\\')));
  assert.ok(!h.includes('ci-repos'));
});

test('discoverRepos finds work trees, does not enter them or vendor dirs', () => {
  const base = join(root, 'disc');
  const a = makeRepo('disc/alpha');
  const b = makeRepo('disc/group/beta');
  makeRepo('disc/node_modules/gamma');
  makeRepo('disc/alpha/nested');
  const found = repos.discoverRepos([base]).map((p) => repos.normPath(p));
  assert.deepEqual(found, [repos.normPath(a), repos.normPath(b)].sort());
});

test('repoInfo: identity, kind, branch, head, main branch, origin', () => {
  const dir = makeRepo('ident');
  git(dir, 'remote', 'add', 'origin', 'https://example.invalid/Acme/Ident.git');
  const info = repos.repoInfo(dir);
  assert.equal(info.kind, 'main');
  assert.equal(info.branch, 'main');
  assert.equal(info.mainBranch, 'main');
  assert.equal(info.head, git(dir, 'rev-parse', 'HEAD'));
  assert.equal(repos.originKey(info.origin), 'acme/ident');
  assert.equal(repos.normPath(info.mainPath), repos.normPath(dir));
  assert.equal(info.excluded, false);
  assert.equal(repos.repoInfo(join(root, 'not-a-repo-xyz')), null);
});

test('worktrees share the repo identity and list as views', () => {
  const dir = makeRepo('wt-main');
  const wt = join(root, 'wt-linked');
  git(dir, 'worktree', 'add', '-q', '-b', 'feat/x', wt);
  const a = repos.repoInfo(dir);
  const b = repos.repoInfo(wt);
  assert.equal(a.commonDir, b.commonDir);
  assert.equal(b.kind, 'worktree');
  assert.equal(b.branch, 'feat/x');
  assert.equal(repos.normPath(b.mainPath), repos.normPath(dir));
  const views = repos.listViews(wt);
  assert.equal(views.length, 2);
  assert.equal(views[0].kind, 'main');
  assert.deepEqual(views.map((v) => v.branch).sort(), ['feat/x', 'main']);
});

test('exclusions: vendor dirs, extensions, user dirs by path', () => {
  assert.equal(repos.pathExclusion('node_modules/x/index.js'), 'vendor-dir:node_modules');
  assert.equal(repos.pathExclusion('a/ThirdParty/b.cpp'), 'vendor-dir:ThirdParty');
  assert.equal(repos.pathExclusion('dist/app.js'), 'vendor-dir:dist');
  for (const n of ['.env', '.env.local', 'cfg/.env.production', 'id.pem', 'a/b/server.key', 'credentials.json', 'credentials-prod.json', 'ENV/.ENV',
    '.envrc', '.env-local', '.env_prod', '.npmrc', '.netrc', '.pypirc', 'id_rsa', 'home/.ssh/id_ed25519', 'id_dsa', 'id_ecdsa',
    'cert.p12', 'x/store.pfx', 'aws-credentials.json', 'gcp/my_credentials_prod.json']) {
    assert.match(repos.pathExclusion(n), /^secret-file:/, n);
  }
  for (const n of ['environment.js', 'env.ts', 'keyboard.js', 'key.js', 'monkey.json', 'src/credentials/index.js', 'credentials.md', 'pem.js',
    'id_rsa.pub', 'id_ed25519.pub', 'npmrc.md', 'netrc.js', 'pypirc.py', 'p12.js', 'pfx.ts', 'credentials.json.md', 'identity.json']) assert.equal(repos.pathExclusion(n), '', n);
  assert.equal(repos.pathExclusion('docs/logo.PNG'), 'ext:.png');
  assert.equal(repos.pathExclusion('x/data.zip'), 'ext:.zip');
  assert.equal(repos.pathExclusion('gen/out.js', ['gen']), 'user-exclude');
  assert.equal(repos.pathExclusion('src/build.js'), '');
  assert.equal(repos.pathExclusion('src/a.mjs'), '');
});

test('exclusions: suffixed SSH keys, credential stores, keystores, tfvars, service-account json', () => {
  for (const n of ['id_rsa_work', 'id_ed25519_sk', 'id_ecdsa_sk', 'id_ecdsa_deploy', 'home/.ssh/id_dsa_old', 'ID_RSA_WORK',
    '.git-credentials', 'home/.htpasswd', '.pgpass', 'app.jks', 'ci/release.keystore', 'infra/prod.tfvars', 'dev.auto.tfvars',
    'service-account.json', 'service-account-prod.json', 'gcp/service-account_ci.json']) {
    assert.match(repos.pathExclusion(n), /^secret-file:/, n);
  }
  for (const n of ['id_rsa_work.pub', 'id_ed25519_sk.pub', 'id_rsa_notes.md', 'id_rsa_helper.ts', 'id_rsax.js', 'identity_rsa', 'id_ed25519.md',
    'git-credentials.md', 'htpasswd.md', 'my.htpasswd.js', 'pgpass.js', 'jks.ts', 'keystore.js', 'keystore.md', 'tfvars.md', 'main.tf',
    'service-accounts.md', 'service-account.md', 'service-account.json.md', 'my-service-account.json', 'service.json']) {
    assert.equal(repos.pathExclusion(n), '', n);
  }
});

test('exclusions: <name>.env, terraform state, p8/ppk/kdbx, secrets.yaml, and service-account keys vs their schemas and examples', () => {
  for (const n of ['prod.env', 'cfg/staging.env', 'APP.ENV', 'terraform.tfstate', 'infra/prod.tfstate.backup', 'terraform.TFSTATE.BACKUP',
    'AuthKey_ABC123.p8', 'deploy/id.ppk', 'vault/db.kdbx', 'secrets.yaml', 'k8s/secrets.yml', 'prod-secrets.yaml', 'app.secrets.yml', 'SECRETS.YAML',
    'service-account.json', 'service_account.json', 'service-account-prod.json', 'gcp/service-account-key.json', 'credentials.json',
    // every name the old service-account*.json rule excluded stays excluded, and Firebase's key file name too
    'service-account.prod.json', 'service-account.dev.json', 'service-account-key.v2.json', 'service-account.gcp.json', 'service-account1.json',
    'service-accountProd.json', 'service-accounts.json', 'serviceAccountKey.json', 'config/serviceAccountKey.JSON',
    // the documentation word must be the last name part: inside a project name it does not exempt
    'credentials-mockingbird.json', 'service-account-sample-app.json', 'credentials-example-prod.json', 'service-account-schema-v2.json',
    'credentials.sampler.json', 'service-account.example.prod.json']) {
    assert.match(repos.pathExclusion(n), /^secret-file:/, n);
  }
  for (const n of ['env.js', 'prod.env.md', 'prod.environment', 'tfstate.md', 'terraform.tfstate.md', 'x.tfstate.json', 'p8.js', 'ppk.ts', 'kdbx.md',
    'secrets.md', 'secrets.yaml.md', 'secrets.json', 'my-secrets-manager.yaml', 'secrets.example.yaml', 'secrets.sample.yml',
    'service-account.schema.json', 'schemas/service-account.schema.json', 'service-account-example.json', 'service-account.example.json',
    'service-account.sample.json', 'service-account.template.json', 'credentials.schema.json', 'credentials-example.json', 'my-service-account.json',
    'service-account.ts', 'service-account.d.ts', 'credentials.mock.json', 'credentials_dummy.json', 'service-account-key.fixture.json',
    'service_account.schema.json']) {
    assert.equal(repos.pathExclusion(n), '', n);
  }
});

test('parseExcludes and userExcludeDirs: dir and project:dir syntax', () => {
  const raw = 'Content/Paks; proj:gen\\out\nother:skip/\n../bad;C:/abs;#c';
  const parsed = repos.parseExcludes(raw);
  assert.deepEqual(parsed, [
    { project: '', dir: 'Content/Paks' }, { project: 'proj', dir: 'gen/out' }, { project: 'other', dir: 'skip' },
  ]);
  assert.deepEqual(repos.userExcludeDirs(['acme/projx'], raw), ['Content/Paks', 'gen/out']);
  assert.deepEqual(repos.userExcludeDirs(['acme/other-thing'], raw), ['Content/Paks', 'skip']);
  assert.equal(repos.excludesHash([]), '');
  assert.equal(repos.excludesHash(['b', 'a']), repos.excludesHash(['a', 'b']));
});

test('listViewFiles: ignored, large, binary, vendor, nested repo and user excludes are left out', () => {
  const dir = makeRepo('files', {
    'src/a.js': 'export const a = 1;\n',
    '.gitignore': 'ignored.txt\n',
    'node_modules/dep/i.js': 'x\n',
    'assets/logo.png': 'png',
    'bin/blob.dat2': Buffer.from([1, 2, 0, 3]).toString('latin1'),
    'gen/out.js': 'gen\n',
  });
  put(dir, 'ignored.txt', 'ignored');
  put(dir, 'untracked.js', 'const u = 1;\n');
  put(dir, 'big.txt', 'x'.repeat(repos.MAX_FILE_BYTES + 10));
  writeFileSync(join(dir, 'raw.bin2'), Buffer.from([65, 0, 66]));
  mkdirSync(join(dir, 'inner'));
  git(join(dir, 'inner'), 'init', '-q', '-b', 'main');
  put(dir, 'inner/z.js', 'z\n');
  const res = repos.listViewFiles(dir, { userDirs: ['gen'] });
  const paths = res.files.map((f) => f.path);
  assert.deepEqual(paths, ['.gitignore', 'src/a.js', 'untracked.js']);
  const why = Object.fromEntries(res.skipped.map((s) => [s.path, s.reason]));
  assert.equal(why['node_modules/dep/i.js'], 'vendor-dir:node_modules');
  assert.equal(why['assets/logo.png'], 'ext:.png');
  assert.equal(why['gen/out.js'], 'user-exclude');
  assert.equal(why['big.txt'], 'too-large');
  assert.equal(why['raw.bin2'], 'binary');
  assert.equal(why['inner/'], 'nested-repo');
  assert.ok(!('ignored.txt' in why) && !paths.includes('ignored.txt'));
});

test('listViewFiles: OIDs match git for tracked, modified and untracked files', () => {
  const dir = makeRepo('oids', { 'a.js': 'one\n', 'b.js': 'two\n' });
  put(dir, 'b.js', 'two changed\n');
  put(dir, 'c.js', 'three\n');
  const res = repos.listViewFiles(dir);
  const oid = Object.fromEntries(res.files.map((f) => [f.path, f.oid]));
  assert.equal(oid['a.js'], git(dir, 'rev-parse', 'HEAD:a.js'));
  assert.equal(oid['b.js'], git(dir, 'hash-object', 'b.js'));
  assert.notEqual(oid['b.js'], git(dir, 'rev-parse', 'HEAD:b.js'));
  assert.equal(oid['c.js'], git(dir, 'hash-object', 'c.js'));
  assert.equal(res.files.find((f) => f.path === 'a.js').tracked, true);
  assert.equal(res.files.find((f) => f.path === 'c.js').tracked, false);
  assert.equal(repos.hashFile(dir, 'c.js'), oid['c.js']);
});

test('listViewFiles: autocrlf OIDs follow git clean filters', () => {
  const dir = makeRepo('crlf', { 'a.txt': 'x\n' });
  git(dir, 'config', 'core.autocrlf', 'true');
  writeFileSync(join(dir, 'new.txt'), 'l1\r\nl2\r\n');
  const res = repos.listViewFiles(dir);
  const f = res.files.find((x) => x.path === 'new.txt');
  const viaGit = execFileSync('git', ['hash-object', 'new.txt'], { cwd: dir, encoding: 'utf8', windowsHide: true }).trim();
  assert.equal(f.oid, viaGit);
  assert.notEqual(f.oid, git(dir, 'hash-object', '--no-filters', 'new.txt'));
});

test('listViewFiles: a deleted tracked file is dropped', () => {
  const dir = makeRepo('deleted', { 'a.js': 'a\n', 'b.js': 'b\n' });
  rmSync(join(dir, 'b.js'));
  assert.deepEqual(repos.listViewFiles(dir).files.map((f) => f.path), ['a.js']);
});

test('an engine checkout is excluded as a whole repo', () => {
  const dir = makeRepo('engine', { 'Engine/Build/Build.version': '{}\n', 'Engine/Source/a.cpp': 'int a;\n' });
  assert.equal(repos.repoExclusion(dir), 'engine-checkout');
  const info = repos.repoInfo(dir);
  assert.equal(info.excluded, true);
  assert.equal(info.excludeReason, 'engine-checkout');
  const res = repos.listViewFiles(dir);
  assert.equal(res.excluded, 'engine-checkout');
  assert.deepEqual(res.files, []);
});

test('freshness: viewFreshness follows HEAD from files; diffNameStatus lists the change', () => {
  const dir = makeRepo('fresh', { 'a.js': 'a\n', 'b.js': 'b\n' });
  const first = repos.viewFreshness(dir);
  assert.equal(first.changed, true);
  const head1 = first.head;
  assert.equal(head1, git(dir, 'rev-parse', 'HEAD'));
  assert.equal(repos.viewFreshness(dir, { head: head1 }).changed, false);
  put(dir, 'a.js', 'a2\n');
  put(dir, 'c.js', 'c\n');
  git(dir, 'mv', 'b.js', 'd.js');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'two');
  const second = repos.viewFreshness(dir, { head: head1 });
  assert.equal(second.changed, true);
  assert.equal(second.head, git(dir, 'rev-parse', 'HEAD'));
  const d = repos.diffNameStatus(dir, head1, second.head);
  const by = Object.fromEntries(d.map((x) => [x.path, x]));
  assert.equal(by['a.js'].status, 'M');
  assert.equal(by['c.js'].status, 'A');
  assert.equal(by['d.js'].status, 'R');
  assert.equal(by['d.js'].oldPath, 'b.js');
});

test('freshness: packed refs and a detached HEAD still resolve', () => {
  const dir = makeRepo('packed');
  const head = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'pack-refs', '--all');
  assert.equal(repos.readHead(dir), head);
  git(dir, 'checkout', '-q', '--detach');
  assert.equal(repos.readHead(dir), head);
  assert.equal(repos.readBranch(dir), '');
});

test('mergeBase: fork point against the main branch', () => {
  const dir = makeRepo('mb');
  const base = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', '-b', 'topic');
  put(dir, 'n.js', 'n\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'topic');
  assert.equal(repos.mergeBase(dir, 'main'), base);
});
