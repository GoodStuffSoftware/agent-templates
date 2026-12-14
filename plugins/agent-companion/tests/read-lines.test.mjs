// scripts/lib/read-lines.mjs: a synchronous line reader that works in chunks (0.36.21).
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, appendFileSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import './isolate.mjs';
import { readLines } from '../scripts/lib/read-lines.mjs';

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), `ac-readlines-${process.pid}-`));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
}

test('read-lines: the same lines at every chunk size, with multi-byte characters across chunks and a long line', () => {
  withDir((dir) => {
    const f = join(dir, 'a.jsonl');
    const lines = ['{"a":1}', '', 'é日本語😀 mixed ✓', 'x'.repeat(5000), '{"last":true}'];
    writeFileSync(f, `${lines.join('\n')}\n`);
    for (const chunkBytes of [1, 2, 3, 5, 7, 64, 4096, 1 << 20]) {
      assert.deepEqual([...readLines(f, { chunkBytes })], lines, `chunk ${chunkBytes}`);
    }
  });
});

test('read-lines: the last line without a newline is yielded and marked unterminated while it is handled', () => {
  withDir((dir) => {
    const f = join(dir, 'a.jsonl');
    writeFileSync(f, 'one\ntwo\nthr');
    const info = {};
    const seen = [];
    for (const l of readLines(f, { chunkBytes: 3, info })) seen.push([l, info.unterminated]);
    assert.deepEqual(seen, [['one', false], ['two', false], ['thr', true]]);
    assert.equal(info.unterminated, false);
    assert.equal(info.bytes, 11);
  });
});

test('read-lines: CRLF is cut off the line, an empty file gives nothing, a file of one newline gives one empty line', () => {
  withDir((dir) => {
    const f = join(dir, 'a.jsonl');
    writeFileSync(f, 'a\r\nb\r\n');
    assert.deepEqual([...readLines(f, { chunkBytes: 2 })], ['a', 'b']);
    writeFileSync(f, '');
    assert.deepEqual([...readLines(f)], []);
    writeFileSync(f, '\n');
    assert.deepEqual([...readLines(f)], ['']);
  });
});

test('read-lines: a file that grows while it is read is followed to the end it has; an unreadable file throws and is closed', () => {
  withDir((dir) => {
    const f = join(dir, 'a.jsonl');
    writeFileSync(f, 'first\n');
    const seen = [];
    for (const l of readLines(f, { chunkBytes: 4 })) {
      seen.push(l);
      if (l === 'first') appendFileSync(f, 'second\nthird');
    }
    assert.deepEqual(seen, ['first', 'second', 'third']);
    assert.throws(() => [...readLines(join(dir, 'missing.jsonl'))], (e) => e.code === 'ENOENT');
    mkdirSync(join(dir, 'd'));
    assert.throws(() => [...readLines(join(dir, 'd'))]); // a folder is not a file: the error reaches the caller
  });
});
