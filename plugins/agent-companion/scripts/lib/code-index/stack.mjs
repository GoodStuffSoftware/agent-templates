// Stack labels for the code index (plan 1.5): read from manifests at the repo root and one level down.
// Reads files only, never runs a process. Labels feed `--scope stack:<label>` and repo.stack (JSON array).

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/** Directories the one-level-down manifest scan never enters. */
const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', 'third_party', 'ThirdParty', 'external', 'Intermediate',
  'Binaries', 'DerivedDataCache', 'Saved', '.venv', 'venv', 'dist', 'build', 'out', '__pycache__']);

const readText = (p) => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };
const listDir = (p) => { try { return readdirSync(p, { withFileTypes: true }); } catch { return []; } };

/** package.json dependency names that add a framework label. */
const NODE_FRAMEWORKS = [
  ['react', /^react$|^react-dom$/],
  ['next', /^next$/],
  ['electron', /^electron$/],
  ['vite', /^vite$/],
];

function nodeLabels(text, labels) {
  labels.add('node');
  let pkg;
  try { pkg = JSON.parse(text); } catch { return; }
  if (!pkg || typeof pkg !== 'object') return;
  const deps = new Set();
  for (const k of ['dependencies', 'devDependencies', 'peerDependencies']) {
    if (pkg[k] && typeof pkg[k] === 'object') for (const d of Object.keys(pkg[k])) deps.add(d);
  }
  for (const [label, re] of NODE_FRAMEWORKS) if ([...deps].some((d) => re.test(d))) labels.add(label);
}

/** Add the labels one directory's own manifest files imply. */
function scanDir(dir, labels) {
  const entries = listDir(dir);
  const names = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));
  if (names.has('package.json')) nodeLabels(readText(join(dir, 'package.json')), labels);
  if (names.has('pyproject.toml') || names.has('requirements.txt')) labels.add('python');
  for (const n of names) {
    if (/\.(csproj|sln)$/i.test(n)) labels.add('dotnet');
    if (/\.(uproject|uplugin)$/i.test(n)) labels.add('unreal');
  }
  if (names.has('go.mod')) labels.add('go');
  if (names.has('Cargo.toml')) labels.add('rust');
  if (names.has('build.gradle') || names.has('build.gradle.kts') || names.has('pom.xml')) {
    labels.add('jvm');
    const gradle = readText(join(dir, names.has('build.gradle') ? 'build.gradle' : 'build.gradle.kts'));
    if (/com\.android\.|android\s*\{/.test(gradle) || names.has('AndroidManifest.xml')) labels.add('android');
  }
  if (names.has('CMakeLists.txt')) labels.add('cpp');
  if (isGameMod(dir, entries)) labels.add('game-mod');
}

/** A game-mod marker: a Mods folder holding Scripts/main.lua, or *.pak / *.usmap files. */
function isGameMod(dir, entries) {
  for (const e of entries) {
    if (e.isFile() && /\.(usmap)$/i.test(e.name)) return true;
    if (!e.isDirectory() || e.name.toLowerCase() !== 'mods') continue;
    const mods = join(dir, e.name);
    for (const m of listDir(mods)) {
      if (m.isFile() && /\.(pak|usmap)$/i.test(m.name)) return true;
      if (m.isDirectory() && (existsSync(join(mods, m.name, 'Scripts', 'main.lua')) || existsSync(join(mods, m.name, 'scripts', 'main.lua')))) return true;
    }
  }
  return false;
}

/** Stack labels for a repo root: manifests at the root and in each immediate subdirectory. Sorted, unique. */
export function detectStack(root) {
  const labels = new Set();
  scanDir(root, labels);
  for (const e of listDir(root)) {
    if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
    scanDir(join(root, e.name), labels);
  }
  return [...labels].sort();
}

/** True when a `--scope stack:<label>` filter matches a stored repo.stack JSON string or array. */
export function stackMatches(stack, label) {
  let arr = stack;
  if (typeof stack === 'string') { try { arr = JSON.parse(stack); } catch { arr = []; } }
  return Array.isArray(arr) && arr.includes(String(label).toLowerCase());
}
