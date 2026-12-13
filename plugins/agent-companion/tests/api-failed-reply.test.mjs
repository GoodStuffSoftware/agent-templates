// api-failed-reply: the saved reply of a failed API review holds no secret of any known shape (0.36.18).
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { keepFailedReply, redactReply } from '../scripts/lib/api-failed-reply.mjs';

test('keepFailedReply: GitHub tokens, AWS keys, Bearer values and NAME=secret are cut from the saved file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'afr-'));
  try {
    const text = 'GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789\nAWS AKIAABCDEFGHIJKLMNOP\nAuthorization: Bearer abcdefghijklmnop1234\nDB_PASSWORD=hunter2hunter2\nkey sk-ant-api03-REALKEY123456';
    const file = keepFailedReply({ text, key: 'sk-ant-api03-REALKEY123456', id: 'r1', why: 'no verdict', dir });
    const body = readFileSync(file, 'utf8');
    for (const secret of ['ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'AKIAABCDEFGHIJKLMNOP', 'abcdefghijklmnop1234', 'hunter2hunter2', 'REALKEY123456']) {
      assert.ok(!body.includes(secret), `${secret} must not be saved`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('redactReply: still cuts the exact key', () => {
  assert.equal(redactReply('a MYKEYVALUE b', 'MYKEYVALUE'), 'a [key removed] b');
});
