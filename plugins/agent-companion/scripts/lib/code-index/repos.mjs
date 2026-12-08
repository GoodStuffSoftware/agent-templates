// Repo discovery, identity, views, blob OIDs, exclusions and freshness inputs for the code index (plan 1.3-1.5).
// Synchronous, Node built-ins only. Every process is started with execFileSync and windowsHide. Nothing here hashes
// in a hook: listViewFiles runs git and reads files, so only the indexer and the CLI call it.
// Telemetry stores no raw paths: use hashId() for any path or repo identity that goes into a telemetry row.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, lstatSync, openSync, readSync, closeSync, existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

const IS_WIN = process.platform === 'win32';

/** Largest file the index reads (bytes). */
export const MAX_FILE_BYTES = 1024 * 1024;
/** Bytes checked for a NUL to call a file binary. */
export const BINARY_PROBE_BYTES = 8192;
/** Most directories discoverRepos visits. */
export const DISCOVER_MAX_DIRS = 50000;

/** Directory names (any path segment) that are vendor, engine, SDK or build output: never indexed. */
export const EXCLUDED_DIRS = new Set(['node_modules', 'vendor', 'third_party', 'ThirdParty', 'external', 'Intermediate',
  'Binaries', 'DerivedDataCache', 'Saved', '.venv', 'dist', 'build', 'out']);

/** Archive, media and other non-source extensions (lowercase, with dot). */
export const EXCLUDED_EXTS = new Set([
  '.zip', '.7z', '.rar', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.zst', '.jar', '.war', '.apk', '.aab', '.ipa', '.iso', '.dmg', '.cab', '.msi', '.nupkg',
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp', '.tif', '.tiff', '.psd', '.svgz', '.heic', '.exr', '.hdr', '.dds', '.tga',
  '.mp3', '.wav', '.ogg', '.flac', '.aac', '.m4a', '.wem', '.bnk', '.mp4', '.mkv', '.mov', '.avi', '.webm', '.wmv',
  '.ttf', '.otf', '.woff', '.woff2', '.eot', '.pdf', '.exe', '.dll', '.so', '.dylib', '.lib', '.a', '.o', '.obj', '.pdb', '.bin', '.dat',
  '.uasset', '.umap', '.pak', '.ucas', '.utoc', '.fbx', '.blend', '.mdb', '.sqlite', '.db', '.wasm', '.class', '.pyc',
]);

// ---------- identity helpers ----------

/** Normalize a path for comparison and storage: absolute, forward slashes, lowercase on Windows. */
export function normPath(p) {
  const r = resolve(String(p)).replace(/\\/g, '/').replace(/\/+$/, '');
  return IS_WIN ? r.toLowerCase() : r;
}

/** Stable short hash of a path or repo identity, for telemetry (never the raw value). */
export function hashId(value) {
  const v = typeof value === 'string' && (isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value)) ? normPath(value) : String(value);
  return createHash('sha256').update(v).digest('hex').slice(0, 16);
}

/** owner/name from a git remote URL (https, ssh, scp-style, file); '' when there is none. */
export function originKey(url) {
  const s = String(url || '').trim().replace(/\.git\/?$/, '').replace(/\/+$/, '');
  if (!s) return '';
  const m = /[/:]([^/:]+)\/([^/:]+)$/.exec(s);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : '';
}

/**
 * The repo key: origin owner/name, else the main folder's name; on a collision with a key in `taken` a 4-hex suffix
 * from the common dir is appended. Anchors use it.
 */
export function repoKey(origin, mainPath, commonDir, taken = new Set()) {
  const base = originKey(origin) || basename(String(mainPath)).toLowerCase() || 'repo';
  if (!taken.has(base)) return base;
  return `${base}-${hashId(commonDir || mainPath).slice(0, 4)}`;
}

// ---------- git ----------

/** Run git in `cwd`; returns stdout, or null when git fails. Never opens a window. */
export function git(cwd, args, { input, maxBuffer = 512 * 1024 * 1024 } = {}) {
  try {
    return execFileSync('git', args, { cwd, input, encoding: 'utf8', windowsHide: true, maxBuffer, stdio: ['pipe', 'pipe', 'ignore'] });
  } catch { return null; }
}

const readText = (p) => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };

/** { gitDir, commonDir } from .git files only (no process); null when `root` is not a work tree root. */
export function gitDirs(root) {
  const dotGit = join(root, '.git');
  let gitDir;
  try {
    const st = lstatSync(dotGit);
    if (st.isDirectory()) gitDir = dotGit;
    else {
      const m = /^gitdir:\s*(.+)$/m.exec(readText(dotGit));
      if (!m) return null;
      gitDir = isAbsolute(m[1].trim()) ? m[1].trim() : resolve(root, m[1].trim());
    }
  } catch { return null; }
  const c = readText(join(gitDir, 'commondir')).trim();
  return { gitDir, commonDir: c ? (isAbsolute(c) ? c : resolve(gitDir, c)) : gitDir };
}

/** The commit HEAD points at, from files only; '' when unreadable. */
export function readHead(root) {
  const d = gitDirs(root);
  if (!d) return '';
  const head = readText(join(d.gitDir, 'HEAD')).trim();
  const m = /^ref:\s*(\S+)/.exec(head);
  if (!m) return head;
  for (const base of [d.gitDir, d.commonDir]) {
    const v = readText(join(base, m[1])).trim();
    if (v) return v;
  }
  for (const line of readText(join(d.commonDir, 'packed-refs')).split(/\r?\n/)) {
    const pm = /^(\S+)\s+(\S+)$/.exec(line);
    if (pm && pm[2] === m[1]) return pm[1];
  }
  return '';
}

/** The branch name HEAD points at, from files only; '' when detached. */
export function readBranch(root) {
  const d = gitDirs(root);
  if (!d) return '';
  const m = /^ref:\s*refs\/heads\/(\S+)/.exec(readText(join(d.gitDir, 'HEAD')).trim());
  return m ? m[1] : '';
}

// ---------- discovery ----------

/**
 * Work tree roots under each root (a root that is itself a repo counts). Does not enter a repo it finds, node_modules
 * or hidden directories. Breadth-first, capped at maxDirs directories and maxDepth levels.
 */
export function discoverRepos(roots, { maxDepth = 4, maxDirs = DISCOVER_MAX_DIRS } = {}) {
  const found = new Map();
  let visited = 0;
  for (const root of [].concat(roots || [])) {
    if (!root) continue;
    const queue = [[resolve(root), 0]];
    while (queue.length && visited < maxDirs) {
      const [dir, depth] = queue.shift();
      visited++;
      if (gitDirs(dir)) { found.set(normPath(dir), resolve(dir)); continue; }
      if (depth >= maxDepth) continue;
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.') || EXCLUDED_DIRS.has(e.name) || e.name === '__pycache__') continue;
        queue.push([join(dir, e.name), depth + 1]);
      }
    }
  }
  return [...found.values()].sort();
}

/** Repo-level exclusion reason for a work tree root, '' when indexable: an engine checkout. */
export function repoExclusion(root) {
  if (existsSync(join(root, 'Engine', 'Build', 'Build.version'))) return 'engine-checkout';
  return '';
}

/**
 * Identity of the repo a work tree belongs to:
 * { root, commonDir, mainPath, kind: 'main'|'worktree', branch, head, origin, mainBranch, excluded, excludeReason }.
 * (`clone`, a second checkout of the same origin, is for the indexer to assign by comparing origins.)
 * null when `root` is not a git work tree.
 */
export function repoInfo(root) {
  const d = gitDirs(root);
  if (!d) return null;
  const commonDir = normPath(d.commonDir);
  const mainPath = basename(d.commonDir) === '.git' ? dirname(d.commonDir) : d.commonDir;
  const kind = normPath(d.gitDir) === commonDir ? 'main' : 'worktree';
  const origin = (git(root, ['config', '--get', 'remote.origin.url']) || '').trim();
  const reason = repoExclusion(root);
  return {
    root: resolve(root), commonDir, mainPath: resolve(mainPath), kind,
    branch: readBranch(root), head: readHead(root), origin,
    mainBranch: mainBranchOf(root, mainPath),
    excluded: !!reason, excludeReason: reason || null,
  };
}

/** The repo's main branch: origin/HEAD, else main or master if present, else the main checkout's branch. */
export function mainBranchOf(root, mainPath = root) {
  const sym = (git(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']) || '').trim();
  if (sym) return sym.replace(/^origin\//, '');
  for (const b of ['main', 'master']) {
    if (git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`]) !== null) return b;
  }
  return readBranch(mainPath) || '';
}

/** Every work tree of the repo `root` belongs to: [{ path, head, branch, kind, prunable }] (git worktree list). */
export function listViews(root) {
  const out = git(root, ['worktree', 'list', '--porcelain']);
  if (!out) return [];
  const views = [];
  let cur = null;
  for (const line of out.split(/\r?\n/)) {
    if (!line) { if (cur) views.push(cur); cur = null; continue; }
    const sp = line.indexOf(' ');
    const key = sp < 0 ? line : line.slice(0, sp);
    const val = sp < 0 ? '' : line.slice(sp + 1);
    if (key === 'worktree') cur = { path: resolve(val), head: '', branch: '', kind: views.length === 0 ? 'main' : 'worktree', prunable: false, bare: false };
    else if (!cur) continue;
    else if (key === 'HEAD') cur.head = val;
    else if (key === 'branch') cur.branch = val.replace(/^refs\/heads\//, '');
    else if (key === 'bare') cur.bare = true;
    else if (key === 'prunable') cur.prunable = true;
  }
  if (cur) views.push(cur);
  return views.filter((v) => !v.bare);
}

// ---------- freshness inputs ----------

/** merge-base of HEAD with the main branch (origin's first), '' when none. */
export function mergeBase(root, mainBranch) {
  for (const ref of [`origin/${mainBranch}`, mainBranch]) {
    if (!ref || ref === 'origin/') continue;
    const out = (git(root, ['merge-base', 'HEAD', ref]) || '').trim();
    if (out) return out;
  }
  return '';
}

/**
 * Freshness of a view against what was stored: { head, branch, changed } from .git files only (cheap, hook-safe).
 * `prev` is { head } from the view row; changed is true when HEAD moved or nothing was stored.
 */
export function viewFreshness(root, prev = {}) {
  const head = readHead(root);
  return { head, branch: readBranch(root), changed: !prev.head || head !== prev.head };
}

/** Files changed between two commits: [{ status: 'A'|'M'|'D'|'R'|..., path, oldPath? }] (git diff --name-status -z -M). */
export function diffNameStatus(root, oldRev, newRev) {
  const out = git(root, ['diff', '--name-status', '-z', '-M', oldRev, newRev]);
  if (out === null) return null;
  const parts = out.split('\0');
  const res = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i];
    if (!code) continue;
    const status = code[0];
    if (status === 'R' || status === 'C') { res.push({ status, oldPath: parts[i + 1], path: parts[i + 2] }); i += 2; }
    else { res.push({ status, path: parts[i + 1] }); i += 1; }
  }
  return res;
}

// ---------- exclusions ----------

/**
 * Parse a code_store_excludes style option: entries split on ";" or a line break, each "dir" (every repo) or
 * "project:dir" (repos whose key or folder name starts with project); relative to the repo root.
 */
export function parseExcludes(raw) {
  const out = [];
  for (const part of String(raw || '').split(/[;\r\n]+/)) {
    let s = part.trim();
    if (!s) continue;
    let project = '';
    const m = /^([A-Za-z0-9_.-]+):(?![\\/])(.*)$/.exec(s);
    if (m) { project = m[1].toLowerCase(); s = m[2].trim(); }
    s = s.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '');
    if (!s || s.startsWith('!') || s.startsWith('#') || /(^|\/)\.\.(\/|$)/.test(s) || /^[A-Za-z]:/.test(s)) continue;
    out.push({ project, dir: s });
  }
  return out;
}

/** The directories a parsed exclude list applies to a repo named by `names` (key, folder names). */
export function userExcludeDirs(names, raw) {
  const ns = [].concat(names || []).map((n) => String(n).toLowerCase());
  const entries = Array.isArray(raw) ? raw : parseExcludes(raw);
  return entries.filter((e) => !e.project || ns.some((n) => n.startsWith(e.project) || n.split('/').pop().startsWith(e.project))).map((e) => e.dir);
}

/** Short stable hash of the user exclude dirs, to detect that the option changed since the last build. */
export function excludesHash(dirs) {
  const d = [...new Set(dirs || [])].sort();
  return d.length ? createHash('sha1').update(JSON.stringify(d)).digest('hex').slice(0, 12) : '';
}

/**
 * File names that hold secrets, never indexed whatever the directory (matched against the basename, case-insensitive): .env*
 * (also .envrc, .env-local) and <name>.env (prod.env), *.pem, *.key, *.p12, *.pfx, *.jks, *.keystore, *.p8, *.ppk, *.kdbx,
 * *.tfvars, *.tfstate and *.tfstate.backup, secrets.yaml and secrets.yml (also with a dot-, dash- or underscore-ended prefix,
 * prod-secrets.yaml), .npmrc, .netrc, .pypirc, .git-credentials, .htpasswd, .pgpass, the extensionless private keys id_rsa,
 * id_dsa, id_ecdsa and id_ed25519 with an optional dot-free suffix (id_rsa_work, id_ed25519_sk; any file with a dot after the
 * suffix, .pub included, passes), *credentials*.json and service-account*.json.
 * The two .json rules skip documentation names: a name whose LAST part before .json is example, sample, schema, template, fixture, mock or dummy,
 * set off by a dot, dash or underscore (service-account.schema.json, credentials-example.json, a.sample.json), is indexed. The word elsewhere in
 * the name does not count (credentials-mockingbird.json, service-account-sample-app.json and service-account.prod.json stay excluded).
 * Service-account keys: a basename that starts with service-account, service_account or serviceaccount (Firebase's serviceAccountKey.json)
 * and ends in .json, whatever lies between; my-service-account.json does not start with it and is indexed.
 */
const DOC_NAME = String.raw`(?!.*[._-](?:example|sample|schema|template|fixture|mock|dummy)\.json$)`; // lookahead: a documentation name (the word is the last name part) is not a secret
export const SECRET_FILE_RE = new RegExp('^(?:' + [
  String.raw`\.env.*`, String.raw`.*\.env`,
  String.raw`.*\.(?:pem|key|p12|pfx|jks|keystore|tfvars|p8|ppk|kdbx|tfstate(?:\.backup)?)`,
  String.raw`(?:.*[._-])?secrets\.ya?ml`,
  String.raw`\.(?:npmrc|netrc|pypirc|git-credentials|htpasswd|pgpass)`,
  String.raw`id_(?:rsa|dsa|ecdsa|ed2551[9])(?:_[^.]*)?`,
  DOC_NAME + String.raw`.*credentials.*\.json`,
  DOC_NAME + String.raw`service[-_]?account.*\.json`,
].join('|') + ')$', 'i');

/**
 * Why a repo-relative path is not indexed from its name alone (no file read): 'vendor-dir:<name>', 'user-exclude',
 * 'ext:<.ext>', 'secret-file:<name>', or '' when it passes. `userDirs` are root-anchored directories.
 */
export function pathExclusion(relPath, userDirs = []) {
  const p = String(relPath).replace(/\\/g, '/');
  for (const d of userDirs) if (p === d || p.startsWith(`${d}/`)) return 'user-exclude';
  const segs = p.split('/');
  for (let i = 0; i < segs.length - 1; i++) if (EXCLUDED_DIRS.has(segs[i])) return `vendor-dir:${segs[i]}`;
  if (SECRET_FILE_RE.test(segs[segs.length - 1])) return `secret-file:${segs[segs.length - 1]}`;
  const dot = segs[segs.length - 1].lastIndexOf('.');
  if (dot > 0) {
    const ext = segs[segs.length - 1].slice(dot).toLowerCase();
    if (EXCLUDED_EXTS.has(ext)) return `ext:${ext}`;
  }
  return '';
}

/** True when the first BINARY_PROBE_BYTES of the file hold a NUL byte (or the file cannot be read). */
export function looksBinary(absPath) {
  let fd;
  try {
    fd = openSync(absPath, 'r');
    const buf = Buffer.alloc(BINARY_PROBE_BYTES);
    const n = readSync(fd, buf, 0, BINARY_PROBE_BYTES, 0);
    return buf.subarray(0, n).includes(0);
  } catch { return true; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ } }
}

// ---------- files and blob OIDs ----------

const splitZ = (s) => (s ? s.split('\0').filter(Boolean) : []);

/**
 * The indexable files of a view with their git blob OIDs.
 * Tracked unchanged files take the index OID from `git ls-files -s` (no hashing); modified and untracked files are
 * hashed through `git hash-object --stdin-paths` (git's clean filters, so autocrlf matches). Git-ignored files,
 * nested git roots, submodules, symlinks, files over 1 MB, binaries, archive/media extensions, vendor directories
 * and user excludes are left out and listed in `skipped` with the reason.
 * Returns { files: [{ path, oid, size, mtimeMs, tracked }], skipped: [{ path, reason }], excluded: '' | reason }.
 * `excluded` non-empty means the whole repo is excluded and files is empty. Does not run in hooks.
 */
export function listViewFiles(root, { userDirs = [], maxBytes = MAX_FILE_BYTES } = {}) {
  const result = { files: [], skipped: [], excluded: repoExclusion(root) };
  if (result.excluded) return result;

  const staged = git(root, ['ls-files', '-z', '-s']);
  if (staged === null) { result.excluded = 'not-a-repo'; return result; }
  const tracked = new Map(); // path -> oid
  const submodules = new Set();
  for (const rec of splitZ(staged)) {
    const tab = rec.indexOf('\t');
    const [mode, oid, stage] = rec.slice(0, tab).split(' ');
    const path = rec.slice(tab + 1);
    if (mode === '160000') { submodules.add(path); continue; }
    if (stage !== '0' && tracked.has(path)) continue;
    tracked.set(path, oid);
  }
  const modified = new Set(splitZ(git(root, ['ls-files', '-z', '-m']) || ''));
  const deleted = new Set(splitZ(git(root, ['ls-files', '-z', '-d']) || ''));
  const untracked = splitZ(git(root, ['ls-files', '-z', '-o', '--exclude-standard']) || '');

  const candidates = [];
  const consider = (path, isTracked) => {
    if (path.endsWith('/')) { result.skipped.push({ path, reason: 'nested-repo' }); return; }
    if (deleted.has(path) || submodules.has(path)) return;
    const why = pathExclusion(path, userDirs);
    if (why) { result.skipped.push({ path, reason: why }); return; }
    if (/[\r\n]/.test(path)) { result.skipped.push({ path, reason: 'odd-name' }); return; }
    const abs = join(root, path);
    let st;
    try { st = lstatSync(abs); } catch { return; }
    if (!st.isFile()) { result.skipped.push({ path, reason: st.isSymbolicLink() ? 'symlink' : 'not-file' }); return; }
    if (st.size > maxBytes) { result.skipped.push({ path, reason: 'too-large' }); return; }
    if (looksBinary(abs)) { result.skipped.push({ path, reason: 'binary' }); return; }
    candidates.push({ path, size: st.size, mtimeMs: Math.floor(st.mtimeMs), tracked: isTracked });
  };
  for (const p of tracked.keys()) consider(p, true);
  for (const p of untracked) consider(p, false);

  const toHash = candidates.filter((c) => !c.tracked || modified.has(c.path));
  const hashed = new Map();
  if (toHash.length) {
    const out = git(root, ['hash-object', '--stdin-paths'], { input: `${toHash.map((c) => c.path).join('\n')}\n` });
    const oids = out === null ? [] : out.split(/\r?\n/).filter(Boolean);
    if (oids.length === toHash.length) toHash.forEach((c, i) => hashed.set(c.path, oids[i]));
  }
  for (const c of candidates) {
    const oid = hashed.get(c.path) || (c.tracked && !modified.has(c.path) ? tracked.get(c.path) : '');
    if (!oid) { result.skipped.push({ path: c.path, reason: 'hash-failed' }); continue; }
    result.files.push({ path: c.path, oid, size: c.size, mtimeMs: c.mtimeMs, tracked: c.tracked });
  }
  result.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return result;
}

/** Hash one working file's content the way git would (clean filters applied); '' on failure. */
export function hashFile(root, relPath) {
  return (git(root, ['hash-object', '--', relPath]) || '').trim();
}
