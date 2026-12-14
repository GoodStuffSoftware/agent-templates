// The knowledge cost and replay readers go through the shared line reader: a record holding U+2028 is one record, a file that
// cannot be read is named in the command's own output, and a file longer than the read chunk is read in full.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanFile, project, readJsonl } from '../scripts/lib/knowledge-cost.mjs';
import { render } from '../scripts/knowledge-cost.mjs';
import { extractEvents, replay } from '../scripts/lib/knowledge-replay.mjs';

const T0 = Date.now() - 3_600_000;
const at = (n) => new Date(T0 + n * 60e3).toISOString();
const asst = (n, id, ctx, text = '') => JSON.stringify({
  type: 'assistant', timestamp: at(n),
  message: { id, model: 'm', content: [{ type: 'text', text }], usage: { input_tokens: 10, cache_creation_input_tokens: ctx - 10, cache_read_input_tokens: 0 } },
});
const withTmp = (fn) => async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kr-'));
  try { await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};
const LS = ' ';
const PS = ' ';

test('scanFile counts a record holding U+2028, U+2029 and a lone CR as one turn', withTmp(async (dir) => {
  const f = join(dir, 's.jsonl');
  // JSON.stringify leaves U+2028 and U+2029 raw; the lone CR is put in raw by hand.
  writeFileSync(f, [asst(1, 'm1', 1000, `a${LS}b${PS}c\rd`).replace('\\r', '\r'), asst(2, 'm2', 2000)].join('\n') + '\n');
  const unread = [];
  const s = await scanFile({ path: f, kind: 'main', sessionId: 's' }, { unread });
  assert.deepEqual(s.turns.map((t) => t.ctx), [1000, 2000]);
  assert.deepEqual(unread, []);
}));

test('extractEvents counts a tool call in a record holding U+2028', withTmp(async (dir) => {
  const f = join(dir, 's.jsonl');
  const use = (id, text) => JSON.stringify({ type: 'assistant', timestamp: at(1), message: { content: [{ type: 'text', text }, { type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } }] } });
  writeFileSync(f, `${use('t1', `x${LS}y`)}\n${use('t2', `x${PS}y`)}\n`);
  const ev = await extractEvents({ path: f, kind: 'main', sessionId: 's' }, {});
  assert.equal(ev.filter((e) => e.channel === 'before-tool').length, 2);
}));

test('a transcript that cannot be read is named, in the scan and in the printed figures', withTmp(async (dir) => {
  const bad = join(dir, 'not-a-file.jsonl');
  mkdirSync(bad); // opening a folder as a file fails
  const unread = [];
  const s = await scanFile({ path: bad, kind: 'main', sessionId: 's' }, { unread });
  assert.deepEqual(s.turns, []);
  assert.equal(unread.length, 1);
  assert.equal(unread[0].file, bad);
  const text = render({ kind: 'knowledge-baseline', window: { since: '1d' }, lead: {}, worker: {}, channels: {}, unread_note: '1 file not read: not-a-file.jsonl' });
  assert.match(text, /1 file not read: not-a-file\.jsonl/);
  const ev = [];
  const u2 = [];
  ev.push(...(await extractEvents({ path: bad, kind: 'main', sessionId: 's' }, { unread: u2 })));
  assert.equal(u2.length, 1);
}));

test('a missing transcript is no file and not an unread one', withTmp(async (dir) => {
  const unread = [];
  await scanFile({ path: join(dir, 'none.jsonl'), kind: 'main', sessionId: 's' }, { unread });
  assert.deepEqual(unread, []);
}));

test('a file over the read chunk is counted in full (injected small limit)', withTmp(async (dir) => {
  const f = join(dir, 'big.jsonl');
  const lines = Array.from({ length: 40 }, (_, i) => asst(i, `m${i}`, 1000 + i, `é${LS}`.repeat(30)));
  writeFileSync(f, lines.join('\n') + '\n');
  const small = await scanFile({ path: f, kind: 'main', sessionId: 's' }, { chunkBytes: 64 });
  const whole = await scanFile({ path: f, kind: 'main', sessionId: 's' }, {});
  assert.equal(small.turns.length, 40);
  assert.deepEqual(small.turns, whole.turns);
  const rows = readJsonl(f, []);
  assert.equal(rows.length, 40);
}));

test('replay: an unreadable fires log is named and the gate does not pass', withTmp(async (dir) => {
  const root = join(dir, 'projects', 'p');
  mkdirSync(root, { recursive: true });
  const logDir = join(dir, 'fires.jsonl');
  mkdirSync(logDir);
  const r = await replay({ since: '1d', root: join(dir, 'projects'), file: logDir, kn: { records: [] }, registration: null });
  assert.equal(r.files_unread.length, 1);
  assert.match(r.unread_note, /1 file not read: fires\.jsonl/);
  assert.equal(r.gate.pass, false);
  assert.match(r.gate.reason, /not read/);
}));

test('project: an unreadable fires log is named in the projection', withTmp(async (dir) => {
  const logDir = join(dir, 'fires.jsonl');
  mkdirSync(logDir);
  const r = await project({ since: '1d', root: join(dir, 'projects'), file: logDir, scans: [], suppressTexts: [], staticAdds: {} });
  assert.match(r.unread_note, /fires\.jsonl/);
  assert.match(render(r), /NOTE: 1 file not read/);
}));
