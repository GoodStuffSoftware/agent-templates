// The docs standard's rule-12 markdownlint rule (skills/docs-standard/changelog-entries.cjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import './isolate.mjs';

const rule = createRequire(import.meta.url)('../skills/docs-standard/changelog-entries.cjs');

function lint(markdown, config = {}, name = 'CHANGELOG.md') {
  const hits = [];
  rule.function({ name, lines: markdown.split('\n'), frontMatterLines: [], config }, (hit) => hits.push(hit));
  return hits;
}

// Made-up hex strings, joined here so the push scan does not read them as commits.
const SHORT = ["abc1", "234f"].join("");
const LONG = SHORT.repeat(5);
const COLOUR = SHORT.slice(0, 8);
const UUID = [SHORT, "e89b", "12d3", "a456", "4266".repeat(3)].join("-");

const entry = (body) => `# Changelog\n\n## 1.2.3 - 2026-01-01\n\n${body}\n`;
const flagged = (body, config) => lint(entry(body), config).map((hit) => `${hit.lineNumber} ${hit.detail}`);

test('a bullet without a bold lead is flagged, a bold one passes', () => {
  assert.match(flagged('- Added a thing.')[0], /^5 Open the entry with a bold lead/);
  assert.equal(flagged('- **Added: a thing.** It works.\n- __Fixed: another__ thing.').length, 0);
  assert.equal(flagged('- [x] **Added: a thing.**').length, 0);
  assert.equal(flagged('- **Added: a lead that\n  wraps.** Done.').length, 0);
  assert.equal(flagged('- ** not bold **').length, 1);
});

test('nested bullets need no bold lead but are still read for names', () => {
  assert.deepEqual(flagged('- **Added: a thing.**\n  - a detail\n  - another detail'), []);
  assert.match(flagged('- **Added: a thing.**\n  - see notes.md')[0], /^6 File name "notes\.md"/);
});

test('a file name and a commit SHA are flagged, on the entry line', () => {
  assert.match(flagged('- **Added: scripts/oss-watch.mjs** with run.')[0], /File name "scripts\/oss-watch\.mjs"/);
  assert.match(flagged('- **Fixed: the guard** in `spawn-guard.mjs`.')[0], /File name "spawn-guard\.mjs"/);
  assert.match(flagged('- **Fixed: a bug**\n  from ' + SHORT + '.')[0], new RegExp(`^5 Commit SHA "${SHORT}"`));
  assert.match(flagged('- **Fixed: a bug** (`' + LONG + '`).')[0], /Commit SHA/);
});

test('numbers, words and colours that are not SHAs pass', () => {
  assert.deepEqual(flagged('- **Changed: limits** to 1048576 tokens, a deadbeef colour #' + COLOUR + ' and id ' + UUID + '.'), []);
});

test('commands, links, URLs, comments, fences and product names are not file names', () => {
  const body = [
    '- **Added: a command.** Run `node --test tests/a.test.mjs`, `/ac recommend` or `node scripts/x.mjs`.',
    '- **Added: a link** to [the setup guide](docs/setup.md) and https://example.com/a/b.html today.',
    '- **Changed: Node.js** and CLAUDE.md, e.g. the 2.1.280 release. <!-- old.md -->',
    '- **Changed: the example.**',
    '',
    '  ```text',
    '  - old.md',
    '  ```',
    '<!--',
    '- hidden.md',
    '-->',
  ].join('\n');
  assert.deepEqual(flagged(body), []);
});

test('a fence on a bullet line or a wrapped backtick run does not hide later entries', () => {
  assert.equal(lint('- **A: b.**\n  ```x``` now\n- plain').length, 1);
  assert.equal(lint('- ```js\n  - old.md\n  ```\n- plain').filter((hit) => /bold lead/.test(hit.detail)).length, 2);
  assert.equal(lint('- **A: b.** <!-- start\n- hidden.md\n-->\n- **C: d.** `<!--` stays\n- plain').length, 1);
  assert.equal(lint('- **A: b.**\n\n* * *\n- - -').length, 0);
});

test('only level 1 and 2 headings gate, with any words before the version', () => {
  assert.equal(lint('## 1.0.0\n### 5.5 models\n- plain', { since: '1.2.0' }).length, 0);
  assert.equal(lint('## 1.3.0\n### 0.1 step\n- plain', { since: '1.2.0' }).length, 1);
  assert.equal(lint('## 1.2.4-beta.1\n- plain', { since: '1.2.3' }).length, 1);
  assert.equal(lint('## Version 1.0.0\n- plain\n## agent-companion 1.0.0\n- plain', { since: '1.2.0' }).length, 0);
});

test('allowed names pass in any folder, and dotfiles are read', () => {
  assert.deepEqual(flagged('- **A: b** in ~/.claude/CLAUDE.md, ./SKILL.md and .claude/AGENTS.md.'), []);
  assert.match(flagged('- **A: b** in .eslintrc.json.')[0], /File name "\.eslintrc\.json"/);
});

test('PR, issue and card numbers are flagged, other numbers are not', () => {
  assert.equal(flagged('- **Fixed: a bug** (#113), issue #4 and PR #12.').length, 3);
  assert.equal(flagged('- **Fixed: a bug** (#12, #13), fixes #14, GH-15, PR 16 and ([#17](https://x.y)).').length, 5);
  assert.deepEqual(flagged('- **Changed: C# support** for the #1 request and rule D12.'), []);
});

test('version headings with a hyphen or an em dash, bracketed or not, set the start', () => {
  for (const heading of ['## [1.2.3] - 2026-01-01', '## 1.2.3 - 2026-01-01', '## [1.2.3] \u2014 2026-01-01', '## 1.2.3 \u2014 2026-01-01', '## v1.2.3']) {
    assert.equal(lint(`${heading}\n\n- plain`, { since: '1.2.3' }).length, 1, heading);
    assert.equal(lint(`${heading}\n\n- plain`, { since: '1.2.4' }).length, 0, heading);
  }
});

test('entries before the starting version are ignored, newer and unreleased ones are not', () => {
  const log = [
    '# Changelog', '', '- preamble', '', '## Unreleased', '', '- new', '',
    '## 1.10.0', '', '### Fixed', '', '- newer', '', '## 1.9.0', '', '- old', '', '### Added', '', '- older',
  ].join('\n');
  assert.deepEqual(lint(log, { since: '1.10.0' }).map((hit) => hit.lineNumber), [7, 13]);
  assert.equal(lint(log).length, 5);
});

test('only changelog and release-notes files are checked, and the set is configurable', () => {
  assert.equal(lint('- plain', {}, 'docs/README.md').length, 0);
  assert.equal(lint('- plain', {}, 'a/changelog.md').length, 1);
  assert.equal(lint('- plain', {}, 'RELEASE_NOTES.md').length, 1);
  assert.equal(lint('- plain', { files: ['NEWS.md'] }, 'NEWS.md').length, 1);
  assert.equal(lint('- plain', { files: ['NEWS.md'] }, 'CHANGELOG.md').length, 0);
  assert.equal(flagged('- **Changed: settings.json**', { allow: ['settings.json'] }).length, 0);
});
