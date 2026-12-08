// code-index stack.mjs: stack labels from manifests at the root and one level down (synthetic folders, no git).
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectStack, stackMatches } from '../scripts/lib/code-index/stack.mjs';

const base = realpathSync(mkdtempSync(join(tmpdir(), 'ci-stack-')));
test.after(() => { try { rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } });

let n = 0;
function proj(files) {
  const dir = join(base, `p${n++}`);
  mkdirSync(dir, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const p = join(dir, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, body);
  }
  return dir;
}

test('node plus framework labels from package.json dependencies', () => {
  const dir = proj({ 'package.json': JSON.stringify({ dependencies: { react: '1', next: '1' }, devDependencies: { vite: '1', electron: '1' } }) });
  assert.deepEqual(detectStack(dir), ['electron', 'next', 'node', 'react', 'vite']);
});

test('plain package.json is only node; broken JSON still counts as node', () => {
  assert.deepEqual(detectStack(proj({ 'package.json': '{}' })), ['node']);
  assert.deepEqual(detectStack(proj({ 'package.json': '{ nope' })), ['node']);
});

test('python, go, rust, cpp, dotnet from root manifests', () => {
  assert.deepEqual(detectStack(proj({ 'pyproject.toml': '' })), ['python']);
  assert.deepEqual(detectStack(proj({ 'requirements.txt': '' })), ['python']);
  assert.deepEqual(detectStack(proj({ 'go.mod': 'module m' })), ['go']);
  assert.deepEqual(detectStack(proj({ 'Cargo.toml': '' })), ['rust']);
  assert.deepEqual(detectStack(proj({ 'CMakeLists.txt': '' })), ['cpp']);
  assert.deepEqual(detectStack(proj({ 'App.sln': '', 'x/App.csproj': '' })), ['dotnet']);
});

test('jvm and android from gradle and maven', () => {
  assert.deepEqual(detectStack(proj({ 'pom.xml': '' })), ['jvm']);
  assert.deepEqual(detectStack(proj({ 'build.gradle': "plugins { id 'java' }" })), ['jvm']);
  assert.deepEqual(detectStack(proj({ 'app/build.gradle': "plugins { id 'com.android.application' }" })), ['android', 'jvm']);
});

test('unreal from uproject and uplugin', () => {
  assert.deepEqual(detectStack(proj({ 'Game.uproject': '{}' })), ['unreal']);
  assert.deepEqual(detectStack(proj({ 'Plugins/X/X.uplugin': '{}' })), []);
  assert.deepEqual(detectStack(proj({ 'X/X.uplugin': '{}' })), ['unreal']);
});

test('game-mod markers: Mods/Scripts/main.lua, .pak, .usmap', () => {
  assert.deepEqual(detectStack(proj({ 'Mods/Foo/Scripts/main.lua': '' })), ['game-mod']);
  assert.deepEqual(detectStack(proj({ 'Mods/foo.pak': 'x' })), ['game-mod']);
  assert.deepEqual(detectStack(proj({ 'Mappings.usmap': 'x' })), ['game-mod']);
  assert.deepEqual(detectStack(proj({ 'Other/Foo/Scripts/main.lua': '' })), []);
});

test('manifests one level down count; deeper and vendor directories do not', () => {
  assert.deepEqual(detectStack(proj({ 'web/package.json': '{}', 'svc/go.mod': 'module m' })), ['go', 'node']);
  assert.deepEqual(detectStack(proj({ 'a/b/package.json': '{}' })), []);
  assert.deepEqual(detectStack(proj({ 'node_modules/p/package.json': '{}', 'vendor/go.mod': 'x' })), []);
});

test('empty and missing folders give no labels', () => {
  assert.deepEqual(detectStack(proj({ 'README.md': 'x' })), []);
  assert.deepEqual(detectStack(join(base, 'does-not-exist')), []);
});

test('stackMatches filters by label on JSON or array', () => {
  assert.equal(stackMatches('["node","react"]', 'react'), true);
  assert.equal(stackMatches(['go'], 'Go'), true);
  assert.equal(stackMatches('["node"]', 'python'), false);
  assert.equal(stackMatches('not json', 'node'), false);
});
