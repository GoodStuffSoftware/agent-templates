// Does a vitest run already have a worker limit of its own, or run in a way `--maxWorkers=<n>` would change?
// The queue and the gate add that flag only when this says no. Vitest gives the command line precedence over the config
// file, so a flag added next to `maxWorkers: 1` in the project's config would raise it. Whenever this is unsure it says
// "yes, the project has its own limit": no flag then leaves the run exactly as it was.
//
// Cheap on purpose (it sits on a hook path): no config is loaded or run, only read as text; the read is bounded; nothing is
// spawned. `ctx` is { cwd, env, exists, read }; all but cwd have defaults.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, isAbsolute, resolve, join } from 'node:path';

const EXTS = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'];
const CONFIG_NAMES = ['vitest.config', 'vite.config'].flatMap((n) => EXTS.map((e) => `${n}.${e}`));
const WORKSPACE_NAMES = ['vitest.workspace', 'vitest.projects'].flatMap((n) => [...EXTS, 'json'].map((e) => `${n}.${e}`));
export const MAX_CONFIG_CHARS = 200_000;

/** Words of the project's vitest config that mean it sets its own workers, or a browser run, or other files' settings. */
export const CONFIG_LIMIT_WORDS = /\b(?:maxWorkers|minWorkers|maxThreads|minThreads|maxForks|minForks|singleFork|singleThread|fileParallelism|pool|poolOptions|poolMatchGlobs|browser|workspace|projects|defineWorkspace|extends|mergeConfig)\b/;
// A config that builds on a file next to it (`from './base'`, `import('../x')`, `require('./y')`), or on a computed path.
const CONFIG_RELATIVE = /\b(?:from|import|require)\s*\(?\s*['"`]\.{1,2}(?:[\\/]|['"`])/;
const CONFIG_DYNAMIC = /\b(?:import|require)\s*\(\s*[^'"`\s)]/;
// Settings taken from elsewhere by package name or alias: a re-export, `createRequire`, a module taken as the whole config
// (`module.exports = require('@acme/cfg')`, `defineConfig(await import('~/cfg'))`, a spread of one).
const CONFIG_REEXPORT = /\bexport\s+(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s*from\b|\bcreateRequire\b/;
const CONFIG_INLINE_MODULE = /(?:\bmodule\.exports\s*=|\bexport\s+default\b|\b(?:defineConfig|defineProject|mergeConfig)\s*\(|\.\.\.|\b(?:test|extends)\s*:)\s*(?:await\s+)?(?:require|import)\s*\(/;
const IMPORT_BINDINGS = /\bimport\s+(?:type\s+)?([^'"`;()]+?)\s+from\s*['"]([^'"]+)['"]/g;
const REQUIRE_BINDINGS = /\b(?:const|let|var)\s+([^=;]+?)\s*=\s*(?:await\s+)?(?:require|import)\s*\(\s*['"]([^'"]+)['"]/g;
// Packages whose bindings are tools, not settings: vite, vitest, their plugins, Node itself.
const TOOL_SPEC = /^(?:node:|vite(?:st)?(?:\/|$)|@vitest\/|@vitejs\/)/;
const NODE_BUILTIN = new Set(builtinModules);

const isToolSpec = (spec) => TOOL_SPEC.test(spec) || NODE_BUILTIN.has(spec) || /^\.{1,2}(?:[\\/]|$)/.test(spec);

/** The names an import clause or a destructuring pattern binds: `a, { b as c, d: e }, * as f` gives a, c, e, f. */
function boundNames(clause) {
  const names = [];
  for (const part of clause.replace(/[{}]/g, ',').split(',')) {
    const p = part.trim();
    if (!p) continue;
    const tail = /(?:\bas\s+|:\s*)([\w$]+)$/.exec(p);
    const m = tail ?? /^(?:\*\s+as\s+)?([\w$]+)$/.exec(p);
    if (m) names.push(m[1]);
  }
  return names;
}

/** True when the config takes its settings from a package or alias module: a re-export, or an imported binding used as (or spread into) the config. */
function usesSharedConfig(t) {
  if (CONFIG_REEXPORT.test(t) || CONFIG_INLINE_MODULE.test(t)) return true;
  const names = new Set();
  for (const re of [IMPORT_BINDINGS, REQUIRE_BINDINGS]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(t))) if (!isToolSpec(m[2])) for (const n of boundNames(m[1])) names.add(n);
  }
  for (const n of names) {
    const id = n.replace(/\$/g, '\\$');
    const as = `(?<![\\w$])${id}(?![\\w$])`;
    const used = new RegExp(`(?:\\.\\.\\.\\s*|\\bexport\\s+default\\s+|\\bmodule\\.exports\\s*=\\s*|\\b(?:defineConfig|defineProject|mergeConfig)\\s*\\(\\s*|\\b(?:test|extends)\\s*:\\s*)${as}`);
    if (used.test(t)) return true;
  }
  return false;
}

const ENV_LIMIT = /^VITEST_(?:MIN|MAX)_(?:WORKERS|THREADS|FORKS)$/;
const unq = (w) => String(w).replace(/^["']|["']$/g, '');

/** The first command-line word that already sets workers, a minimum, the pool or the browser, else ''. Words are unquoted. */
export function commandLineLimit(args) {
  for (let k = 0; k < args.length; k += 1) {
    const w = args[k];
    if (/--(?:maxWorkers|max-workers)(?:=|$)/.test(w)) return 'maxWorkers';
    if (/^--(?:min|max)-?(?:workers|threads|forks)(?:=|$)/i.test(w)) return 'min or max setting';
    if (/^--single-?(?:fork|thread)(?:=|$)/i.test(w)) return 'single fork or thread';
    if (/^--(?:no-)?pool-?options\b/i.test(w)) return 'poolOptions';
    if (/^--(?:no-)?browser(?:[.=]|$)/i.test(w)) return 'browser';
    if (/^--workspace(?:=|$)/.test(w)) return 'workspace';
    if (/^--no-(?:file-?parallelism|fileParallelism)$/i.test(w)
      || /^--(?:file-?parallelism|fileParallelism)=(?:false|0)$/i.test(w)
      || (/^--(?:file-?parallelism|fileParallelism)$/i.test(w) && /^(?:false|0)$/.test(args[k + 1] ?? ''))) return 'fileParallelism';
  }
  return '';
}

/** The value of `--name <v>`, `--name=<v>`, `-x <v>` in `args`: { found, value } (value '' when the flag has none). */
function optionValue(args, longName, shortName) {
  let out = { found: false, value: '' };
  for (let k = 0; k < args.length; k += 1) {
    const w = args[k];
    if (w === `--${longName}` || (shortName && w === `-${shortName}`)) out = { found: true, value: args[k + 1] ?? '' };
    else if (w.startsWith(`--${longName}=`)) out = { found: true, value: w.slice(longName.length + 3) };
  }
  return out;
}

/** Why the text of a vitest config rules the flag out, else ''. Comments are not stripped: a doubt means no flag. */
export function configTextLimit(text) {
  const t = String(text);
  if (t.length > MAX_CONFIG_CHARS) return 'config too large to read';
  const m = CONFIG_LIMIT_WORDS.exec(t);
  if (m) return `config mentions ${m[0]}`;
  if (CONFIG_RELATIVE.test(t) || CONFIG_DYNAMIC.test(t) || usesSharedConfig(t)) return 'config builds on another file';
  return '';
}

const bounded = (read, stat, file) => {
  try { if (stat && stat(file).size > MAX_CONFIG_CHARS * 4) return null; } catch { return null; }
  try { const t = read(file); return typeof t === 'string' ? t : null; } catch { return null; }
};

/**
 * Why `--maxWorkers=<n>` must not be added to the vitest run whose own words (after `vitest`, unquoted) are `args`, else ''.
 * Looks at the command line, the environment, and the config vitest would pick: `--config` / `-c`, else the first of
 * vitest.config.* / vite.config.* at or above the root (`--root` / `-r`, else ctx.cwd), the way vitest finds it; a
 * vitest.workspace.* or vitest.projects.* file counts as a workspace. No config at all: nothing in the way.
 * A config that cannot be read, is large, builds on another file or sets any of CONFIG_LIMIT_WORDS: the project's own.
 */
export function vitestOwnLimit(args, ctx = {}) {
  const a = args.map(unq);
  const cl = commandLineLimit(a);
  if (cl) return cl;
  const env = ctx.env ?? process.env;
  for (const k of Object.keys(env ?? {})) if (ENV_LIMIT.test(k) && String(env[k]).trim() !== '') return k;
  const exists = ctx.exists ?? existsSync;
  const read = ctx.read ?? ((f) => readFileSync(f, 'utf8'));
  const stat = ctx.stat === undefined ? (ctx.read ? null : statSync) : ctx.stat;
  const cwd = ctx.cwd ? resolve(ctx.cwd) : '';
  if (!cwd) return 'no working folder';
  const rootArg = optionValue(a, 'root', 'r');
  const root = rootArg.found ? (rootArg.value ? resolve(cwd, rootArg.value) : '') : cwd;
  if (!root) return 'root not readable';
  if (rootArg.found && !exists(root)) return 'root not found';
  const cfgArg = optionValue(a, 'config', 'c');
  let file = null; let dir = null;
  if (cfgArg.found) {
    if (!cfgArg.value || cfgArg.value === 'false') return 'config not readable';
    file = isAbsolute(cfgArg.value) ? cfgArg.value : resolve(root, cfgArg.value);
    if (!exists(file)) return 'config not found';
    dir = dirname(file);
    for (const n of WORKSPACE_NAMES) if (exists(join(dir, n))) return 'workspace';
  } else {
    let d = root;
    for (let i = 0; i < 64 && !file; i += 1) {
      for (const n of WORKSPACE_NAMES) if (exists(join(d, n))) return 'workspace';
      for (const n of CONFIG_NAMES) if (exists(join(d, n))) { file = join(d, n); break; }
      const up = dirname(d);
      if (up === d) break;
      d = up;
    }
    if (!file) return '';
  }
  const text = bounded(read, stat, file);
  if (text === null) return 'config not readable';
  return configTextLimit(text);
}
