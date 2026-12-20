// Shared by the ci-local tests that build a throwaway copy of the repo: copy the plugin files ci-local needs into it.
// The seeds are the entry files; every relative import they make (static, `export ... from`, or `import(...)`) is followed,
// so a file the queue code starts to import is copied without anyone adding its name here.
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';

export const PLUGIN_SEEDS = [
  ['scripts', 'ci-budget.mjs'], ['hooks', 'lib', 'context.mjs'], ['hooks', 'lib', 'holdout.mjs'], ['hooks', 'lib', 'hook-io.mjs'],
  ['hooks', 'lib', 'cloud-runners.mjs'], ['hooks', 'lib', 'routing-profile.mjs'], ['config', 'resource-rules.json'],
];

const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.{1,2}\/[^'"]+)['"]/g;

/** Copy the seeds and everything they import (relative paths only) from `pluginSrc` into `pluginDst`. Returns the copied relative paths. */
export function copyPluginFiles(pluginSrc, pluginDst, seeds = PLUGIN_SEEDS) {
  const root = resolve(pluginSrc);
  const seen = new Set();
  const todo = seeds.map((rel) => resolve(root, ...rel));
  while (todo.length) {
    const file = todo.pop();
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    const text = readFileSync(file);
    const out = join(pluginDst, relative(root, file));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, text);
    if (!/\.(?:mjs|js)$/.test(file)) continue;
    for (const m of text.toString('utf8').matchAll(IMPORT_RE)) todo.push(resolve(dirname(file), m[1]));
  }
  return [...seen].map((f) => relative(root, f));
}
