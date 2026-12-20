// The queue app's server and launcher (stage 1, read only): key, host and origin checks, the fixed page list,
// presence and the end timers, a failing reader, the window plan per platform, and the real process end to end
// (--foreground, and the `resource-queue.mjs app --no-open` verb in the background). The view, outside and page
// modules are other files: the server tests use small fakes, and the process tests only assume the server
// answers with a JSON body whether or not those modules are present. No window is ever opened.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { startQueueServer, keyMatches, leasePidsOf } from '../scripts/lib/queue-app/server.mjs';
import { createCpuMeter, planOpen, openWindow, run, startWired } from '../scripts/queue-app.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const QUEUE_APP = join(ROOT, 'scripts', 'queue-app.mjs');
const RQ = join(ROOT, 'scripts', 'resource-queue.mjs');
const KEY = 'test-key-qz-wx-yu';

const tmp = (p = 'qa-') => mkdtempSync(join(tmpdir(), p));

/** A page folder with the three page files, plus a secret file next to it that no request may reach. */
function pageFolder() {
  const root = tmp();
  const dir = join(root, 'page');
  mkdirSync(dir);
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>fake</title>');
  writeFileSync(join(dir, 'app.css'), 'body{}');
  writeFileSync(join(dir, 'app.js'), 'void 0;');
  writeFileSync(join(root, 'secret.txt'), 'TOP-SECRET-OUTSIDE');
  writeFileSync(join(dir, 'notes.txt'), 'IN-FOLDER-BUT-NOT-LISTED');
  return { root, dir };
}

const okStatus = { resources: [{ name: 'box', holders: [{ pid: 11 }, { pid: 12, boundPid: 13 }] }] };

async function boot(over = {}) {
  const f = pageFolder();
  const calls = { status: 0, view: 0, outside: [] };
  const srv = await startQueueServer({
    readStatus: () => { calls.status += 1; return okStatus; },
    buildView: (status) => { calls.view += 1; return { v: 1, at: 1, ok: true, error: null, seen: status.resources.length }; },
    outside: {
      sample: async (o) => { calls.outside.push(o); return { v: 1, at: 1, ok: true, error: null, groups: [] }; },
      close() { calls.closed = true; },
    },
    pageDir: f.dir, idleMs: 150, startMs: 5000, key: KEY,
    ...over,
  });
  return { srv, calls, f, done: async () => { await srv.close(); rmSync(f.root, { recursive: true, force: true }); } };
}

/** One request with full control of the headers (fetch cannot set Host). */
function req(srv, { path = '/', method = 'GET', headers = {}, key = KEY, host } = {}) {
  return new Promise((resolve, reject) => {
    const h = { Host: host ?? `127.0.0.1:${srv.port}`, ...(key ? { 'x-queue-key': key } : {}), ...headers };
    const r = http.request({ host: '127.0.0.1', port: srv.port, path, method, headers: h, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    r.on('error', reject);
    r.end();
  });
}
const json = (r) => JSON.parse(r.body);

const within = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`timed out: ${what}`)), ms))]);
const refused = (port) => new Promise((resolve) => {
  const s = net.connect({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(false); });
  s.on('error', () => resolve(true));
});

// ---------------------------------------------------------------- key, host, origin

test('a missing or wrong key gets 403 on every api call and nothing is read', async () => {
  const t = await boot();
  try {
    for (const p of ['/api/queue', '/api/outside', '/api/here', '/api/nothing']) {
      assert.equal((await req(t.srv, { path: p, key: null })).status, 403, `${p} without key`);
      assert.equal((await req(t.srv, { path: p, key: 'wrong' })).status, 403, `${p} wrong key`);
      assert.equal((await req(t.srv, { path: p, key: `${KEY}x` })).status, 403, `${p} longer key`);
      assert.equal((await req(t.srv, { path: p, key: KEY.slice(0, -1) })).status, 403, `${p} shorter key`);
    }
    assert.equal(t.calls.status, 0);
    assert.equal(t.calls.outside.length, 0);
    const ok = await req(t.srv, { path: '/api/queue' });
    assert.equal(ok.status, 200);
    assert.equal(json(ok).ok, true);
  } finally { await t.done(); }
});

test('keyMatches compares whole strings and refuses empty and non-strings', () => {
  assert.equal(keyMatches(KEY, KEY), true);
  assert.equal(keyMatches('', KEY), false);
  assert.equal(keyMatches(undefined, KEY), false);
  assert.equal(keyMatches([KEY], KEY), false);
  assert.equal(keyMatches(`${KEY} `, KEY), false);
});

test('a foreign Host or Origin is refused, a local one passes; localhost names work', async () => {
  const t = await boot();
  try {
    assert.equal((await req(t.srv, { path: '/', host: 'evil.example' })).status, 403);
    assert.equal((await req(t.srv, { path: '/', host: `evil.example:${t.srv.port}` })).status, 403);
    assert.equal((await req(t.srv, { path: '/', host: '127.0.0.1' })).status, 403, 'no port');
    assert.equal((await req(t.srv, { path: '/', host: `127.0.0.1:${t.srv.port + 1}` })).status, 403);
    assert.equal((await req(t.srv, { path: '/api/queue', host: `localhost:${t.srv.port}` })).status, 200);
    assert.equal((await req(t.srv, { path: '/api/queue', headers: { Origin: 'https://evil.example' } })).status, 403);
    assert.equal((await req(t.srv, { path: '/api/queue', headers: { Origin: 'null' } })).status, 403);
    assert.equal((await req(t.srv, { path: '/api/queue', headers: { Origin: `http://127.0.0.1:${t.srv.port + 1}` } })).status, 403, 'another local port');
    assert.equal((await req(t.srv, { path: '/api/queue', headers: { Origin: `http://127.0.0.1:${t.srv.port}` } })).status, 200);
    assert.equal((await req(t.srv, { path: '/api/queue', headers: { Origin: `http://localhost:${t.srv.port}` } })).status, 200);
    assert.equal((await req(t.srv, { path: '/api/queue', headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal((await req(t.srv, { path: '/api/queue', headers: { 'Sec-Fetch-Site': 'same-site' } })).status, 403);
    assert.equal((await req(t.srv, { path: '/api/queue', headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 200);
    assert.equal(t.calls.status, 4, 'refused requests read nothing');
  } finally { await t.done(); }
});

test('the server binds loopback only, sets security headers and no CORS headers', async () => {
  const t = await boot();
  try {
    assert.match(t.srv.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    assert.equal(t.srv.pageUrl, `${t.srv.url}#k=${KEY}`);
    const r = await req(t.srv, { path: '/api/queue' });
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.match(r.headers['content-security-policy'], /default-src 'none'/);
    assert.doesNotMatch(r.headers['content-security-policy'], /unsafe-inline/);
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.headers['access-control-allow-origin'], undefined);
    const p = await req(t.srv, { path: '/' });
    assert.equal(p.headers['cache-control'], 'no-store');
    assert.match(p.headers['content-security-policy'], /script-src 'self'/);
    assert.equal(p.headers['access-control-allow-origin'], undefined);
  } finally { await t.done(); }
});

// ---------------------------------------------------------------- paths

test('the page is served from a fixed list; the page needs no key', async () => {
  const t = await boot();
  try {
    const idx = await req(t.srv, { path: '/', key: null });
    assert.equal(idx.status, 200);
    assert.match(idx.headers['content-type'], /text\/html/);
    assert.match(idx.body, /<title>fake/);
    assert.equal((await req(t.srv, { path: '/index.html', key: null })).status, 200);
    assert.match((await req(t.srv, { path: '/app.css', key: null })).headers['content-type'], /text\/css/);
    assert.match((await req(t.srv, { path: '/app.js', key: null })).headers['content-type'], /text\/javascript/);
    assert.equal((await req(t.srv, { path: '/app.js?v=3', key: null })).status, 200, 'a query string does not change the file');
    assert.equal((await req(t.srv, { path: '/notes.txt', key: null })).status, 404, 'in the folder but not on the list');
  } finally { await t.done(); }
});

test('/favicon.ico answers 204 with no key, but still only to a local Host', async () => {
  const t = await boot();
  try {
    const r = await req(t.srv, { path: '/favicon.ico', key: null });
    assert.equal(r.status, 204);
    assert.equal(r.body, '');
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal((await req(t.srv, { path: '/favicon.ico', key: null, host: 'evil.example' })).status, 403);
    assert.equal((await req(t.srv, { path: '/favicon.ico', key: null, method: 'POST' })).status, 405);
  } finally { await t.done(); }
});

test('/api/here has no end of its own: it stays open past idleMs while the window is there', async () => {
  const t = await boot({ idleMs: 100, startMs: 100 });
  try {
    let ended = false;
    const r = http.request({ host: '127.0.0.1', port: t.srv.port, path: '/api/here', headers: { Host: `127.0.0.1:${t.srv.port}`, 'x-queue-key': KEY }, agent: false }, (res) => {
      res.resume(); res.on('end', () => { ended = true; }); res.on('close', () => { ended = true; });
    });
    r.on('error', () => { ended = true; }); r.end();
    await new Promise((x) => setTimeout(x, 600));
    assert.equal(ended, false, 'still open well past idleMs and startMs');
    assert.equal(await refused(t.srv.port), false);
    r.destroy();
  } finally { await t.done(); }
});

test('an unknown path is 404 and no path form reaches outside the page folder', async () => {
  const t = await boot();
  try {
    const forms = [
      '/nothing', '/api', '/api/', '/../secret.txt', '/..%2fsecret.txt', '/%2e%2e/secret.txt', '/%2e%2e%2fsecret.txt',
      '/..%5csecret.txt', '/..\\secret.txt', '\\..\\secret.txt', '/%5c..%5csecret.txt', '/app.js/../../secret.txt',
      '/%252e%252e/secret.txt', '/....//secret.txt', '//secret.txt', '/./../secret.txt', '/app.js%00.png', '/app.js/',
      '/secret.txt', '/page/secret.txt', '/%2e%2e%2f%2e%2e%2fsecret.txt', '/.%2e/secret.txt', '/APP.JS', '/package.json',
      '/..%c0%afsecret.txt', '/%u002e%u002e/secret.txt',
    ];
    for (const p of forms) {
      const r = await req(t.srv, { path: p, key: null });
      assert.ok([400, 403, 404].includes(r.status), `${JSON.stringify(p)} gave ${r.status}`);
      assert.doesNotMatch(r.body, /TOP-SECRET|IN-FOLDER/, `${JSON.stringify(p)} leaked a file`);
    }
    // The same forms below /api/ with the key: still nothing but the three known calls.
    for (const p of ['/api/../secret.txt', '/api/%2e%2e/secret.txt', '/api/queue/x', '/api/queue/..%2f..%2fsecret.txt']) {
      const r = await req(t.srv, { path: p });
      assert.doesNotMatch(r.body, /TOP-SECRET/);
    }
  } finally { await t.done(); }
});

test('a page file missing from the folder is a plain 404, not a crash', async () => {
  const t = await boot();
  try {
    rmSync(join(t.f.dir, 'app.js'));
    const r = await req(t.srv, { path: '/app.js', key: null });
    assert.equal(r.status, 404);
    assert.match(json(r).error, /missing/);
    assert.equal((await req(t.srv, { path: '/' })).status, 200, 'the server stays up');
  } finally { await t.done(); }
});

test('only GET is allowed: POST, PUT, DELETE, PATCH, OPTIONS are refused, with the right key too', async () => {
  const t = await boot();
  try {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      for (const path of ['/', '/api/queue', '/api/here']) {
        const r = await req(t.srv, { path, method });
        assert.equal(r.status, 405, `${method} ${path}`);
        assert.equal(r.headers['access-control-allow-origin'], undefined);
      }
    }
    assert.equal(t.calls.status, 0);
  } finally { await t.done(); }
});

// ---------------------------------------------------------------- reading

test('a throwing readStatus gives ok:false with a plain message and the server stays up', async () => {
  let fail = true;
  const t = await boot({
    readStatus: () => { if (fail) throw new Error(`ledger exploded ${KEY}\n    at secret/stack/line.js:1`); return okStatus; },
    key: KEY,
  });
  try {
    const bad = await req(t.srv, { path: '/api/queue' });
    assert.equal(bad.status, 200);
    const v = json(bad);
    assert.equal(v.ok, false);
    assert.equal(v.v, 1);
    assert.match(v.error, /could not be read/);
    assert.doesNotMatch(bad.body, new RegExp(KEY), 'the key never leaves in an error');
    assert.doesNotMatch(bad.body, /stack|line\.js/, 'one plain line, no stack');
    fail = false;
    assert.equal(json(await req(t.srv, { path: '/api/queue' })).ok, true, 'the next request works');
  } finally { await t.done(); }
});

test('an async rejection and a throwing buildView are the same: ok:false, server up', async () => {
  const a = await boot({ readStatus: async () => { throw new Error('disk gone'); } });
  try {
    const v = json(await req(a.srv, { path: '/api/queue' }));
    assert.equal(v.ok, false);
    assert.match(v.error, /disk gone/);
  } finally { await a.done(); }
  const b = await boot({ buildView: () => { throw new Error('the queue view is not available (no view)'); } });
  try {
    const v = json(await req(b.srv, { path: '/api/queue' }));
    assert.equal(v.ok, false);
    assert.match(v.error, /view is not available/);
    assert.equal((await req(b.srv, { path: '/' })).status, 200);
  } finally { await b.done(); }
});

test('/api/outside passes the lease processes of the last status; failures and a missing sampler are ok:false', async () => {
  const t = await boot();
  try {
    await req(t.srv, { path: '/api/queue' });
    const r = json(await req(t.srv, { path: '/api/outside' }));
    assert.equal(r.ok, true);
    assert.deepEqual(t.calls.outside[0].leasePids.sort((a, b) => a - b), [11, 12, 13]);
  } finally { await t.done(); }
  const noStatus = await boot();
  try {
    await req(noStatus.srv, { path: '/api/outside' });
    assert.deepEqual(noStatus.calls.outside[0].leasePids.sort((a, b) => a - b), [11, 12, 13], 'reads the ledger itself when no queue read came first');
  } finally { await noStatus.done(); }
  const boom = await boot({ outside: { sample: async () => { throw new Error('no helper'); }, close() {} } });
  try {
    const v = json(await req(boom.srv, { path: '/api/outside' }));
    assert.equal(v.ok, false);
    assert.match(v.error, /no helper/);
    assert.equal(json(await req(boom.srv, { path: '/api/queue' })).ok, true);
  } finally { await boom.done(); }
  const none = await boot({ outside: null });
  try {
    const v = json(await req(none.srv, { path: '/api/outside' }));
    assert.equal(v.ok, false);
    assert.match(v.error, /not available/);
  } finally { await none.done(); }
});

test('parallel requests for the same reading share one read', async () => {
  let n = 0; let release;
  const gate = new Promise((r) => { release = r; });
  const t = await boot({ readStatus: async () => { n += 1; await gate; return okStatus; } });
  try {
    const a = req(t.srv, { path: '/api/queue' }); const b = req(t.srv, { path: '/api/queue' });
    await new Promise((r) => setTimeout(r, 50));
    release();
    await Promise.all([a, b]);
    assert.equal(n, 1);
  } finally { await t.done(); }
});

test('leasePidsOf reads holder and bound process numbers and ignores junk', () => {
  assert.deepEqual(leasePidsOf(okStatus).sort((a, b) => a - b), [11, 12, 13]);
  assert.deepEqual(leasePidsOf(null), []);
  assert.deepEqual(leasePidsOf({ resources: [{ holders: [{ pid: 0 }, { pid: 'x' }, null, { pid: -4 }] }, null] }), []);
});

test('the server writes nothing to stdout or stderr and the key is not in any message', async () => {
  const seen = [];
  const o = process.stdout.write; const e = process.stderr.write;
  process.stdout.write = (c, ...a) => { seen.push(String(c)); return o.call(process.stdout, c, ...a); };
  process.stderr.write = (c, ...a) => { seen.push(String(c)); return e.call(process.stderr, c, ...a); };
  const t = await boot({ readStatus: () => { throw new Error(`oops ${KEY}`); } });
  try {
    await req(t.srv, { path: '/api/queue' });
    await req(t.srv, { path: '/api/queue', key: 'wrong' });
    await req(t.srv, { path: '/nothing' });
  } finally {
    await t.done();
    process.stdout.write = o; process.stderr.write = e;
  }
  assert.equal(seen.filter((s) => s.includes(KEY)).length, 0);
});

// ---------------------------------------------------------------- presence and the end

test('the server ends idleMs after the last window closes, and a window opening again keeps it', async () => {
  const t = await boot({ idleMs: 250 });
  const open = () => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: t.srv.port, path: '/api/here', headers: { Host: `127.0.0.1:${t.srv.port}`, 'x-queue-key': KEY }, agent: false }, (res) => {
      res.once('data', () => resolve({ res, req: r })); // the first line arrives: the window is counted
    });
    r.on('error', reject); r.end();
  });
  try {
    const a = await open();
    const b = await open();
    a.req.destroy();
    await new Promise((r) => setTimeout(r, 400)); // longer than idleMs: one window is still there
    assert.equal(await refused(t.srv.port), false, 'one window left: still serving');
    b.req.destroy(); // the last one
    await within(t.srv.closed, 4000, 'the server to end after the last window');
    assert.equal(await refused(t.srv.port), true, 'nothing listens any more');
    assert.equal(t.calls.closed, true, 'the outside sampler was closed');
  } finally { await t.done(); }
});

test('with no window at all the server ends after startMs', async () => {
  const t = await boot({ startMs: 150, idleMs: 10_000 });
  try {
    await within(t.srv.closed, 4000, 'the server to end with no window');
    assert.equal(await refused(t.srv.port), true);
  } finally { await t.done(); }
});

test('close() ends held presence responses and is safe to call twice', async () => {
  const t = await boot();
  try {
    const held = new Promise((resolve) => {
      const r = http.request({ host: '127.0.0.1', port: t.srv.port, path: '/api/here', headers: { Host: `127.0.0.1:${t.srv.port}`, 'x-queue-key': KEY }, agent: false }, (res) => {
        res.resume(); res.on('end', () => resolve('ended')); res.on('close', () => resolve('closed'));
      });
      r.on('error', () => resolve('error')); r.end();
    });
    await new Promise((r) => setTimeout(r, 50));
    await Promise.all([t.srv.close(), t.srv.close()]);
    assert.ok(['ended', 'closed', 'error'].includes(await within(held, 3000, 'held response to end')));
    assert.equal(await refused(t.srv.port), true);
  } finally { await t.done(); }
});

// ---------------------------------------------------------------- the launcher pieces

test('createCpuMeter reports busy cores from the difference between two readings', () => {
  let at = 1000;
  let t = [{ times: { user: 100, nice: 0, sys: 100, idle: 800, irq: 0 } }, { times: { user: 0, nice: 0, sys: 0, idle: 1000, irq: 0 } }];
  const m = createCpuMeter({ read: () => t, now: () => at, minGapMs: 500 });
  assert.equal(m.read(), null, 'too soon after the first reading: not known yet');
  at = 3000;
  t = [{ times: { user: 600, nice: 0, sys: 100, idle: 1300, irq: 0 } }, { times: { user: 0, nice: 0, sys: 0, idle: 2000, irq: 0 } }];
  // busy delta 500 of a total delta 2000 = 0.25 of 2 cores = 0.5 cores
  assert.equal(m.read(), 0.5);
  at = 3100;
  assert.equal(m.read(), 0.5, 'asked again within the gap: same answer');
});

test('createCpuMeter survives an unreadable cpu list', () => {
  const m = createCpuMeter({ read: () => { throw new Error('no cpus'); } });
  assert.equal(m.read(), null);
});

test('planOpen: Edge or Chrome as an app window, else the default browser, on each system', () => {
  const url = 'http://127.0.0.1:5000/#k=abc';
  const only = (...hits) => (p) => hits.some((h) => p.replace(/\\/g, '/').endsWith(h));
  const win = { platform: 'win32', env: { 'PROGRAMFILES(X86)': 'C:\\PF86', PROGRAMFILES: 'C:\\PF', LOCALAPPDATA: 'C:\\LA' } };
  let p = planOpen(url, { ...win, exists: only('Edge/Application/msedge.exe') });
  assert.match(p.file.replace(/\\/g, '/'), /msedge\.exe$/);
  assert.deepEqual(p.args, [`--app=${url}`]);
  assert.equal(p.kind, 'app');
  p = planOpen(url, { ...win, exists: only('Chrome/Application/chrome.exe') });
  assert.match(p.file.replace(/\\/g, '/'), /chrome\.exe$/);
  p = planOpen(url, { ...win, exists: () => false });
  assert.equal(p.kind, 'default');
  assert.equal(p.file, 'rundll32.exe');
  assert.deepEqual(p.args, ['url.dll,FileProtocolHandler', url]);

  p = planOpen(url, { platform: 'darwin', env: {}, exists: only('/Applications/Google Chrome.app') });
  assert.deepEqual([p.file, p.kind], ['open', 'app']);
  assert.deepEqual(p.args, ['-na', 'Google Chrome', '--args', `--app=${url}`]);
  p = planOpen(url, { platform: 'darwin', env: {}, exists: () => false });
  assert.deepEqual([p.file, p.args, p.kind], ['open', [url], 'default']);

  p = planOpen(url, { platform: 'linux', env: { PATH: '/usr/bin:/opt/bin' }, exists: only('/opt/bin/chromium') });
  assert.equal(p.kind, 'app');
  assert.match(p.file.replace(/\\/g, '/'), /\/opt\/bin\/chromium$/);
  p = planOpen(url, { platform: 'linux', env: { PATH: '/usr/bin' }, exists: () => false });
  assert.deepEqual([p.file, p.args, p.kind], ['xdg-open', [url], 'default']);
});

test('openWindow spawns detached with no input and never throws on a missing program', () => {
  const calls = [];
  const fake = (file, args, opts) => { calls.push({ file, args, opts }); return { on() {}, unref() { calls.at(-1).unref = true; } }; };
  openWindow('http://127.0.0.1:1/#k=a', { spawnFn: fake, platform: 'win32', env: { PROGRAMFILES: 'C:\\PF' }, exists: () => true });
  assert.equal(calls[0].opts.detached, true);
  assert.equal(calls[0].opts.stdio, 'ignore');
  assert.equal(calls[0].unref, true);
  assert.equal(calls[0].opts.windowsHide, false, 'a window program: hiding it would hide the page');
  openWindow('http://127.0.0.1:1/#k=a', { spawnFn: fake, platform: 'win32', env: {}, exists: () => false });
  assert.equal(calls[1].opts.windowsHide, true, 'the default-browser helper is hidden');
});

test('run: --no-open prints the address and opens nothing; the default opens and prints no key', async () => {
  const lines = []; const errs = []; const opened = [];
  const fakeStart = async () => ({ pageUrl: 'http://127.0.0.1:4242/#k=SECRETKEY', url: 'http://127.0.0.1:4242/' });
  const io = { out: (l) => lines.push(l), err: (l) => errs.push(l), startInBackground: fakeStart, openWindow: (u) => opened.push(u), env: {} };
  assert.equal(await run(['--no-open'], io), 0);
  assert.deepEqual(opened, []);
  assert.match(lines[0], /http:\/\/127\.0\.0\.1:4242\/#k=SECRETKEY/);
  lines.length = 0;
  assert.equal(await run([], io), 0);
  assert.deepEqual(opened, ['http://127.0.0.1:4242/#k=SECRETKEY']);
  assert.doesNotMatch(lines.join('\n'), /SECRETKEY/, 'the key is not echoed when a window opens');
  assert.equal(errs.length, 0);
});

test('run: an agent session gets the address and one line saying why; --open forces the window; an operator gets the window', async () => {
  const fakeStart = async () => ({ pageUrl: 'http://127.0.0.1:4242/#k=SECRETKEY', url: 'http://127.0.0.1:4242/' });
  const go = async (argv, env) => {
    const lines = []; const opened = [];
    const code = await run(argv, { out: (l) => lines.push(l), err() {}, startInBackground: fakeStart, openWindow: (u) => opened.push(u), env });
    return { code, lines, opened };
  };
  for (const env of [{ CLAUDECODE: '1' }, { CLAUDE_CODE_SESSION_ID: 'x' }]) {
    const r = await go([], env);
    assert.equal(r.code, 0);
    assert.deepEqual(r.opened, [], 'no window for an agent');
    assert.match(r.lines[0], /SECRETKEY/);
    assert.match(r.lines[1], /^No window opened, because an agent session started it/);
  }
  const forced = await go(['--open'], { CLAUDECODE: '1' });
  assert.deepEqual(forced.opened, ['http://127.0.0.1:4242/#k=SECRETKEY']);
  assert.equal(forced.lines.length, 1);
  const flagged = await go(['--no-open'], {});
  assert.match(flagged.lines[1], /because of --no-open/);
  assert.deepEqual((await go([], {})).opened.length, 1, 'an operator terminal still opens the window');
});

test('run: a bad option is exit 2 with usage, and a failed start is exit 1 with a plain message', async () => {
  const errs = [];
  assert.equal(await run(['--bogus'], { out() {}, err: (l) => errs.push(l) }), 2);
  assert.match(errs.join('\n'), /usage: queue-app\.mjs/);
  errs.length = 0;
  const code = await run([], { out() {}, err: (l) => errs.push(l), startInBackground: async () => { throw new Error('the queue app did not start in time'); }, openWindow() { throw new Error('must not open'); } });
  assert.equal(code, 1);
  assert.match(errs[0], /did not start in time/);
});

test('run --foreground serves in this process and ends when the server does', async () => {
  const lines = [];
  let handle;
  const code = await run(['--foreground', '--no-open'], {
    out: (l) => lines.push(l), err() {},
    startWired: async () => {
      handle = await startQueueServer({ readStatus: () => okStatus, buildView: () => ({ ok: true }), pageDir: tmp(), startMs: 100, idleMs: 100 });
      return handle;
    },
  });
  assert.equal(code, 0);
  assert.match(lines[0], /^Queue app: http:\/\/127\.0\.0\.1:\d+\/#k=/);
  assert.equal(await refused(handle.port), true);
});

// ---------------------------------------------------------------- the wired server, reading the real ledger code

test('startWired reads the ledger without writing to it, and a missing view or outside module is a plain ok:false', async () => {
  const ledger = tmp('qa-ledger-');
  const saved = { b: process.env.CI_BUDGET_DIR, l: process.env.CI_LOCAL_LOCK_DIR };
  process.env.CI_BUDGET_DIR = ledger;
  process.env.CI_LOCAL_LOCK_DIR = join(ledger, 'legacy-none');
  const listing = () => JSON.stringify(readdirSync(ledger, { recursive: true }).sort());
  const before = listing();
  const srv = await startWired({ env: process.env, startHelper: () => null });
  try {
    const r = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: srv.port, path: '/api/queue', headers: { Host: `127.0.0.1:${srv.port}`, 'x-queue-key': srv.key } }, (res) => {
        const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(c).toString() }));
      }).on('error', reject);
    });
    assert.equal(r.status, 200);
    const v = JSON.parse(r.body);
    assert.equal(typeof v.ok, 'boolean');
    if (v.ok === false) assert.equal(typeof v.error, 'string'); // view.mjs may not be in this tree yet
    assert.doesNotMatch(r.body, new RegExp(srv.key));
    assert.equal(listing(), before, 'reading the queue created or changed nothing in the ledger folder');
  } finally {
    await srv.close();
    process.env.CI_BUDGET_DIR = saved.b ?? ''; if (saved.b === undefined) delete process.env.CI_BUDGET_DIR;
    process.env.CI_LOCAL_LOCK_DIR = saved.l ?? ''; if (saved.l === undefined) delete process.env.CI_LOCAL_LOCK_DIR;
    rmSync(ledger, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- the real process

function procEnv(extra = {}) {
  const ledger = tmp('qa-proc-');
  return {
    ledger,
    env: { ...process.env, CI_BUDGET_DIR: ledger, CI_LOCAL_LOCK_DIR: join(ledger, 'legacy-none'), ...extra },
  };
}
const keyOf = (address) => /#k=([\w-]+)/.exec(address)?.[1];
const portOf = (address) => Number(/127\.0\.0\.1:(\d+)/.exec(address)?.[1]);
function get(port, key, path, extra = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers: { Host: `127.0.0.1:${port}`, 'x-queue-key': key, ...extra }, agent: false }, (res) => {
      const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(c).toString() }));
    }).on('error', reject);
  });
}
function hold(port, key) {
  return new Promise((resolve, reject) => {
    const r = http.get({ host: '127.0.0.1', port, path: '/api/here', headers: { Host: `127.0.0.1:${port}`, 'x-queue-key': key }, agent: false }, (res) => {
      res.once('data', () => resolve(r));
    });
    r.on('error', (e) => { if (e.code !== 'ECONNRESET') reject(e); });
  });
}

test('--foreground as a real process: serves, ends by itself after the last window, prints the key once', async () => {
  const { ledger, env } = procEnv({ QUEUE_APP_IDLE_MS: '300', QUEUE_APP_START_MS: '10000' });
  const child = spawn(process.execPath, [QUEUE_APP, '--foreground', '--no-open'], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; let errOut = '';
  child.stderr.on('data', (d) => { errOut += d; });
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  try {
    const address = await within(new Promise((resolve) => {
      child.stdout.on('data', (d) => { out += d; const m = /Queue app: (\S+)/.exec(out); if (m) resolve(m[1]); });
    }), 20_000, 'the address line');
    const key = keyOf(address); const port = portOf(address);
    assert.ok(key && port);
    assert.equal((await get(port, 'wrong', '/api/queue')).status, 403);
    const q = await get(port, key, '/api/queue');
    assert.equal(q.status, 200);
    assert.equal(typeof JSON.parse(q.body).ok, 'boolean');
    assert.equal((await get(port, key, '/api/queue', { Host: 'evil.example' })).status, 403);
    const here = await hold(port, key);
    here.destroy();
    assert.equal(await within(exited, 20_000, 'the process to end after the window closed'), 0);
    assert.equal(await refused(port), true);
    assert.equal(errOut, '', 'nothing on stderr');
    assert.equal(out.split(key).length - 1, 1, 'the key appears once, in the address line');
  } finally { try { child.kill(); } catch { /* gone */ } rmSync(ledger, { recursive: true, force: true }); }
});

test('resource-queue app --no-open: returns at once, the server goes on in the background and ends by itself', async () => {
  const { ledger, env } = procEnv({ QUEUE_APP_IDLE_MS: '300', QUEUE_APP_START_MS: '15000' });
  const r = spawnSync(process.execPath, [RQ, 'app', '--no-open'], { env, windowsHide: true, encoding: 'utf8', timeout: 30_000 });
  try {
    assert.equal(r.status, 0, r.stderr);
    const address = /Queue app: (\S+)/.exec(r.stdout)?.[1];
    assert.ok(address, r.stdout);
    const key = keyOf(address); const port = portOf(address);
    assert.equal(r.stderr, '');
    assert.equal((await get(port, key, '/api/queue')).status, 200);
    assert.equal((await get(port, '', '/api/queue')).status, 403);
    const here = await hold(port, key);
    here.destroy();
    // The background server ends on its own: wait for the port to stop answering (bounded).
    const ended = await within((async () => { for (;;) { if (await refused(port)) return true; await new Promise((x) => setTimeout(x, 100)); } })(), 20_000, 'the background server to end');
    assert.equal(ended, true);
  } finally { rmSync(ledger, { recursive: true, force: true }); }
});

test('resource-queue usage lists the app verb; an unknown option to app is exit 2', () => {
  const u = spawnSync(process.execPath, [RQ], { windowsHide: true, encoding: 'utf8' });
  assert.equal(u.status, 2);
  assert.match(u.stderr, /resource-queue\.mjs app \[--no-open\] \[--open\]/);
  const b = spawnSync(process.execPath, [RQ, 'app', '--bogus'], { windowsHide: true, encoding: 'utf8' });
  assert.equal(b.status, 2);
});

// ---------------------------------------------------------------- stage 1 join: the status gets the busy cores the server measured

test('the status reads busy cores from the injected sampler and only reads the ledger', async () => {
  const { resourceStatus } = await import('../scripts/ci-budget.mjs');
  const ledger = tmp('qa-sample-');
  try {
    const before = JSON.stringify(readdirSync(ledger, { recursive: true }).sort());
    const known = resourceStatus({ dir: ledger, sample: true, sampler: () => 21.4, strays: false, sweep: false, alerts: false });
    assert.equal(known.ok, true);
    assert.equal(known.machine.busyCores, 21.4);
    assert.equal(typeof known.machine.externalCores, 'number');
    const unknown = resourceStatus({ dir: ledger, sample: true, sampler: () => NaN, strays: false, sweep: false, alerts: false });
    assert.equal(unknown.machine.busyCores, null);
    assert.equal(JSON.stringify(readdirSync(ledger, { recursive: true }).sort()), before, 'the ledger folder is unchanged');
  } finally { rmSync(ledger, { recursive: true, force: true }); }
});

// ---- End from an agent session (CLAUDECODE), wired as startWired does it

function postJson(srv, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const r = http.request({
      host: '127.0.0.1', port: srv.port, path: '/api/action', method: 'POST', agent: false,
      headers: { host: `127.0.0.1:${srv.port}`, origin: `http://127.0.0.1:${srv.port}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), 'x-queue-key': srv.key },
    }, (res) => { let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(t) })); });
    r.on('error', reject); r.end(data);
  });
}

test('startWired from an agent session: End is off in a queue of its own, the other controls work; the view and the action say so', async () => {
  const ledger = tmp('qa-endoff-');
  const env = { CLAUDECODE: '1', CI_BUDGET_DIR: ledger, CI_LOCAL_LOCK_DIR: join(ledger, 'legacy-none') };
  const srv = await startWired({ env, startHelper: () => null });
  try {
    const q = JSON.parse((await get(srv.port, srv.key, '/api/queue')).body);
    assert.equal(q.controls.enabled, true);
    assert.equal(q.controls.endEnabled, false);
    assert.equal(q.controls.endWhy, 'Ending programs is off, because this page was started from an agent session. Start it from your own terminal to use it.');
    const r = await postJson(srv, { action: 'end', items: [{ pid: 2147480000, start: 1 }] });
    assert.equal(r.json.code, 'end-off');
    assert.equal(r.json.message, q.controls.endWhy);
  } finally { await srv.close(); rmSync(ledger, { recursive: true, force: true }); }
});

test('startWired with QUEUE_APP_END_ONLY: End is on, limited to that file name, and the view says which', async () => {
  const ledger = tmp('qa-endonly-');
  const env = { CLAUDECODE: '1', CI_BUDGET_DIR: ledger, CI_LOCAL_LOCK_DIR: join(ledger, 'legacy-none'), QUEUE_APP_END_ONLY: 'zz-waiter.exe' };
  const srv = await startWired({ env, startHelper: () => null });
  try {
    const q = JSON.parse((await get(srv.port, srv.key, '/api/queue')).body);
    assert.equal(q.controls.endEnabled, true);
    assert.equal(q.controls.endOnly, 'zz-waiter.exe');
  } finally { await srv.close(); rmSync(ledger, { recursive: true, force: true }); }
});

test('the answer to an action carries a view read after the action, not one that was already in flight', async () => {
  let acted = false; let calls = 0; let release;
  const gate = new Promise((r) => { release = r; });
  const t = await boot({
    readStatus: async () => { calls += 1; const snap = acted; if (calls === 1) await gate; return { resources: [], snap }; },
    buildView: (status) => ({ v: 1, ok: true, snap: status.snap }),
    actions: { run: async () => { acted = true; return { ok: true, action: 'x', id: null, message: 'done' }; } },
    controls: { enabled: true, why: '' },
  });
  try {
    const slow = req(t.srv, { path: '/api/queue' }); // a read that started before the action
    await new Promise((r) => setTimeout(r, 50));
    setTimeout(release, 150);
    const r = await postJson(t.srv, { action: 'x' });
    assert.equal(r.json.ok, true);
    assert.equal(r.json.view.snap, true, 'the view was read after the action ran');
    await slow;
  } finally { release(); await t.done(); }
});

// ---- finding: reap_never reaches the sampler and End

test('startWired passes the operator reap_never list to the outside reading and End leaves that program alone', async () => {
  const ledger = tmp('qa-never-');
  const T = 1_700_000_000_000;
  const rows = () => [
    { pid: 910001, ppid: 1, name: 'zz-keepme.exe', exe: '', cmd: 'zz-keepme.exe --serve', creationTime: T, memMb: 10, cpuMs: 0 },
    { pid: 910002, ppid: 1, name: 'zz-other.exe', exe: '', cmd: 'zz-other.exe', creationTime: T, memMb: 10, cpuMs: 0 },
  ];
  const killed = [];
  const env = { CI_BUDGET_DIR: ledger, CI_LOCAL_LOCK_DIR: join(ledger, 'legacy-none') };
  const srv = await startWired({
    env, startHelper: () => null, reap: { policy: 'on', never: 'zz-keepme' },
    outsideSeams: { snapshot: async () => rows(), primeMs: 5, exitHook: false, minSpanMs: 0 },
    enderSeams: { kill: (t) => { killed.push(t.pid); return { ok: true }; } },
  });
  try {
    const o = JSON.parse((await get(srv.port, srv.key, '/api/outside')).body);
    const p = o.groups.flatMap((g) => g.procs).find((x) => x.pid === 910001);
    assert.equal(p.protected, true);
    assert.match(p.why, /never-end list/);
    const r = await postJson(srv, { action: 'end', items: [{ pid: 910001, start: T }] });
    assert.equal(r.json.ended, 0);
    assert.deepEqual(killed, []);
  } finally { await srv.close(); rmSync(ledger, { recursive: true, force: true }); }
});

// ---- finding: End fails closed when the never-end list cannot be read

const NEVER_OFF = 'Ending programs is off, because your never-end list could not be read.';

async function endStateWith(extra) {
  const ledger = tmp('qa-neverbad-');
  const env = { CI_BUDGET_DIR: ledger, CI_LOCAL_LOCK_DIR: join(ledger, 'legacy-none') };
  const killed = [];
  const srv = await startWired({ env, startHelper: () => null, settingsProblems: () => [], enderSeams: { kill: (t) => { killed.push(t.pid); return { ok: true }; } }, outsideSeams: { snapshot: async () => [], primeMs: 5, exitHook: false, minSpanMs: 0 }, ...extra });
  try {
    const q = JSON.parse((await get(srv.port, srv.key, '/api/queue')).body);
    const r = await postJson(srv, { action: 'end', items: [{ pid: 2147480000, start: 1 }] });
    return { q, r: r.json, killed };
  } finally { await srv.close(); rmSync(ledger, { recursive: true, force: true }); }
}

test('a never-end list that cannot be read switches End off with a plain sentence; the other controls stay on', async () => {
  const bad = [
    { reap: { policy: 'on', never: 42 } },
    { reap: { policy: 'on', never: { a: 1 } } },
    { reap: { policy: 'on', never: ['zz-ok', 7] } },
    { reap: { policy: 'on', never: '/(unclosed/' } },
    { reap: { policy: 'on', get never() { throw new Error('unreadable'); } } },
    { settingsProblems: () => [{ key: null, kind: 'malformed', message: 'x' }] },
    { settingsProblems: () => [{ key: null, kind: 'unreadable', message: 'x' }] },
    { settingsProblems: () => [{ key: 'reap_never', kind: 'wrong-type', message: 'x' }] },
    { settingsProblems: () => { throw new Error('cannot tell'); } },
  ];
  for (const extra of bad) {
    const { q, r, killed } = await endStateWith(extra);
    assert.equal(q.controls.enabled, true, JSON.stringify(Object.keys(extra)));
    assert.equal(q.controls.endEnabled, false);
    assert.equal(q.controls.endWhy, NEVER_OFF);
    assert.equal(r.code, 'end-off');
    assert.equal(r.message, NEVER_OFF);
    assert.deepEqual(killed, []);
  }
});

test('a missing never-end list or a problem with another option leaves End on', async () => {
  const good = [
    { reap: { policy: 'on' } }, { reap: { policy: 'on', never: '' } }, { reap: { policy: 'on', never: 'zz-a, /zz-b/i' } },
    { reap: { policy: 'on', never: ['zz-a', '/zz-b/'] } },
    { settingsProblems: () => [{ key: 'other_option', kind: 'wrong-type', message: 'x' }] },
  ];
  for (const extra of good) {
    const { q, r } = await endStateWith(extra);
    assert.equal(q.controls.endEnabled, true, JSON.stringify(extra));
    assert.notEqual(r.code, 'end-off');
  }
});

// ---- finding: QUEUE_APP_END_ONLY in an agent session needs the program file inside the queue folder

test('startWired from an agent session with QUEUE_APP_END_ONLY: only that program file inside the queue folder is ended', async () => {
  const ledger = tmp('qa-endonlydir-');
  const elsewhere = tmp('qa-elsewhere-');
  const inFile = join(ledger, 'zz-waiter.exe'); const outFile = join(elsewhere, 'zz-waiter.exe');
  writeFileSync(inFile, ''); writeFileSync(outFile, '');
  const T = 1_700_000_000_000;
  const rows = () => [
    { pid: 920001, ppid: 1, name: 'zz-waiter.exe', exe: inFile, cmd: `"${inFile}" --serve`, creationTime: T, memMb: 10, cpuMs: 0 },
    { pid: 920002, ppid: 1, name: 'zz-waiter.exe', exe: outFile, cmd: `"${outFile}" --serve`, creationTime: T, memMb: 10, cpuMs: 0 },
  ];
  const killed = [];
  const env = { CLAUDECODE: '1', CI_BUDGET_DIR: ledger, CI_LOCAL_LOCK_DIR: join(ledger, 'legacy-none'), QUEUE_APP_END_ONLY: 'zz-waiter.exe' };
  const srv = await startWired({
    env, startHelper: () => null, reap: { policy: 'on', never: '' },
    outsideSeams: { snapshot: async () => rows(), primeMs: 5, exitHook: false, minSpanMs: 0 },
    enderSeams: { kill: (t) => { killed.push(t.pid); return { ok: true }; } },
  });
  try {
    const r = await postJson(srv, { action: 'end', items: [{ pid: 920001, start: T }, { pid: 920002, start: T }] });
    assert.deepEqual(killed, [920001]);
    assert.equal(r.json.ended, 1);
  } finally { await srv.close(); rmSync(ledger, { recursive: true, force: true }); rmSync(elsewhere, { recursive: true, force: true }); }
});

// ---- the never-end list is checked again at every End request

test('a never-end list that becomes unreadable while the page is open: the next End is refused and the page says why', async () => {
  const ledger = tmp('qa-neverlate-');
  const T = 1_700_000_000_000;
  const rows = () => [{ pid: 930001, ppid: 1, name: 'zz-late.exe', exe: '', cmd: 'zz-late.exe', creationTime: T, memMb: 10, cpuMs: 0 }];
  let problems = [];
  const killed = [];
  const env = { CI_BUDGET_DIR: ledger, CI_LOCAL_LOCK_DIR: join(ledger, 'legacy-none') };
  const srv = await startWired({
    env, startHelper: () => null, settingsProblems: () => problems,
    outsideSeams: { snapshot: async () => rows(), primeMs: 5, exitHook: false, minSpanMs: 0 },
    enderSeams: { kill: (t) => { killed.push(t.pid); return { ok: true }; } },
  });
  try {
    const before = JSON.parse((await get(srv.port, srv.key, '/api/queue')).body);
    assert.equal(before.controls.endEnabled, true);
    problems = [{ key: null, kind: 'unreadable', message: 'x' }]; // the rules file turns unreadable after the start
    const after = JSON.parse((await get(srv.port, srv.key, '/api/queue')).body);
    assert.equal(after.controls.endEnabled, false);
    assert.equal(after.controls.endWhy, NEVER_OFF);
    const r = await postJson(srv, { action: 'end', items: [{ pid: 930001, start: T }] });
    assert.equal(r.json.code, 'end-off');
    assert.equal(r.json.message, NEVER_OFF);
    assert.deepEqual(killed, []);
    problems = []; // readable again: End works again
    const ok = await postJson(srv, { action: 'end', items: [{ pid: 930001, start: T }] });
    assert.notEqual(ok.json.code, 'end-off');
    assert.deepEqual(killed, [930001]);
  } finally { await srv.close(); rmSync(ledger, { recursive: true, force: true }); }
});

test('a never-end list that turns unreadable while the process list is being read: that End ends nothing', async () => {
  const ledger = tmp('qa-neverrace-');
  const T = 1_700_000_000_000;
  let problems = []; let armed = false;
  const rows = async () => {
    if (armed) problems = [{ key: null, kind: 'unreadable', message: 'x' }]; // the list goes bad during the slow reading
    return [{ pid: 940001, ppid: 1, name: 'zz-race.exe', exe: '', cmd: 'zz-race.exe', creationTime: T, memMb: 10, cpuMs: 0 }];
  };
  const killed = [];
  const env = { CI_BUDGET_DIR: ledger, CI_LOCAL_LOCK_DIR: join(ledger, 'legacy-none') };
  const srv = await startWired({
    env, startHelper: () => null, settingsProblems: () => problems,
    outsideSeams: { snapshot: rows, primeMs: 5, exitHook: false, minSpanMs: 0 },
    enderSeams: { kill: (t) => { killed.push(t.pid); return { ok: true }; } },
  });
  try {
    armed = true;
    const r = await postJson(srv, { action: 'end', items: [{ pid: 940001, start: T }] });
    assert.equal(r.json.code, 'end-off');
    assert.equal(r.json.message, NEVER_OFF);
    assert.deepEqual(killed, []);
  } finally { await srv.close(); rmSync(ledger, { recursive: true, force: true }); }
});
