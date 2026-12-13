// The queue app's local web server (stage 1: read only).
//
// Loopback only (127.0.0.1, a free port). Every request is checked for Host and Origin (DNS rebinding and
// cross-site pages), every /api/ call for the key (header x-queue-key, constant-time compare). The page files
// come from a fixed list of names, never from the request path. Nothing here writes a file, a log line or the
// ledger; the key lives in memory and in the address handed to the window (see queue-app.mjs).
//
// startQueueServer({ readStatus, buildView, outside, pageDir, idleMs, startMs, key, now })
//   -> Promise<{ url, pageUrl, key, port, closed, close() }>
//   readStatus()      -> the ledger status (sync or async); may throw
//   buildView(status) -> QueueView (sync or async); may throw
//   outside           -> { sample({ leasePids }) -> Promise<OutsideView>, close() } or null
//   pageDir           -> folder holding index.html, app.css, app.js
//   idleMs            -> end this long after the last window closed (default 10 s)
//   startMs           -> end this long after start if no window ever opened (default 60 s)
//   url is the address without the key; pageUrl carries it in the fragment (#k=...), which a browser never sends
//   to a server. closed resolves when the server has ended (idle end or close()).

import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const DEFAULT_IDLE_MS = 10_000;
export const DEFAULT_START_MS = 60_000;

// The only files the server will ever read for a page request: request path -> [file name, content type].
const PAGE_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
]);

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

const digest = (s) => createHash('sha256').update(String(s)).digest();

/** Constant-time compare of two strings of any length (both are hashed to the same length first). */
export function keyMatches(given, expected) {
  if (typeof given !== 'string' || !given) return false;
  return timingSafeEqual(digest(given), digest(expected));
}

/** The lease processes in a status: each live holder's process number, plus the one it is bound to. */
export function leasePidsOf(status) {
  const pids = new Set();
  for (const r of Array.isArray(status?.resources) ? status.resources : []) {
    for (const h of Array.isArray(r?.holders) ? r.holders : []) {
      for (const p of [h?.pid, h?.boundPid]) if (Number.isInteger(p) && p > 0) pids.add(p);
    }
  }
  return [...pids];
}

/** A short plain sentence from whatever was thrown; never longer than 200 characters, never the key. */
function plainMessage(e, key) {
  let m = String((e && e.message) || e || 'unknown problem').split(/\r?\n/)[0].trim();
  if (key) m = m.split(key).join('[hidden]');
  return m.length > 200 ? `${m.slice(0, 197)}...` : m || 'unknown problem';
}

/** Start the server. Rejects only when the port cannot be bound. */
export function startQueueServer({
  readStatus, buildView, outside = null, pageDir, idleMs = DEFAULT_IDLE_MS, startMs = DEFAULT_START_MS,
  key = randomBytes(24).toString('base64url'), now = Date.now, leasePids = null,
} = {}) {
  if (typeof readStatus !== 'function') throw new TypeError('startQueueServer needs readStatus()');
  if (typeof buildView !== 'function') throw new TypeError('startQueueServer needs buildView()');

  let port = 0;
  let ended = false;
  let lastStatus = null;
  const present = new Set(); // open /api/here responses
  const inflight = new Map(); // one read at a time per kind: parallel windows share it
  let timer = null;
  let resolveClosed;
  const closed = new Promise((r) => { resolveClosed = r; });

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      try { send(res, 500, { ok: false, error: `The queue app hit a problem: ${plainMessage(e, key)}` }); } catch { /* socket gone */ }
    });
  });
  server.on('clientError', (_e, socket) => { try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch { /* gone */ } });

  function send(res, code, body, extra = {}) {
    if (res.headersSent) { try { res.end(); } catch { /* gone */ } return; }
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(code, {
      ...SECURITY_HEADERS,
      'Content-Type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(text),
      ...extra,
    });
    res.end(text);
  }

  const hostOk = (h) => h === `127.0.0.1:${port}` || h === `localhost:${port}`;
  const originOk = (o) => o === `http://127.0.0.1:${port}` || o === `http://localhost:${port}`;

  async function shared(kind, fn) {
    if (inflight.has(kind)) return inflight.get(kind);
    const p = (async () => fn())().finally(() => inflight.delete(kind));
    inflight.set(kind, p);
    return p;
  }

  async function readQueue() {
    const at = now();
    try {
      const status = await readStatus();
      lastStatus = status;
      const view = await buildView(status);
      return view && typeof view === 'object' ? view : { v: 1, at, ok: false, error: 'The queue view came back empty.' };
    } catch (e) {
      return { v: 1, at, ok: false, error: `The queue could not be read: ${plainMessage(e, key)}` };
    }
  }

  async function readOutside() {
    const at = now();
    if (!outside || typeof outside.sample !== 'function') {
      return { v: 1, at, ok: false, error: 'The outside reading is not available here.', spanMs: 0, cores: null, groups: [] };
    }
    try {
      if (!lastStatus) { try { lastStatus = await readStatus(); } catch { /* no lease list: sample without it */ } }
      const pids = typeof leasePids === 'function' ? leasePids() : leasePidsOf(lastStatus);
      const view = await outside.sample({ leasePids: pids });
      return view && typeof view === 'object' ? view : { v: 1, at, ok: false, error: 'The outside reading came back empty.', spanMs: 0, cores: null, groups: [] };
    } catch (e) {
      return { v: 1, at, ok: false, error: `The outside reading failed: ${plainMessage(e, key)}`, spanMs: 0, cores: null, groups: [] };
    }
  }

  async function handle(req, res) {
    // Order matters: who is asking first (before any path or file is looked at), then what.
    if (!hostOk(req.headers.host)) return send(res, 403, { ok: false, error: 'Wrong host.' });
    const origin = req.headers.origin;
    if (origin !== undefined && !originOk(origin)) return send(res, 403, { ok: false, error: 'Wrong origin.' });
    const site = req.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin' && site !== 'none') return send(res, 403, { ok: false, error: 'Wrong origin.' });
    if (req.method !== 'GET') return send(res, 405, { ok: false, error: 'Read only: only GET is allowed.' }, { Allow: 'GET' });

    // The raw path, compared as text: no decoding, no normalising, so nothing like "..", "%2e" or "\" can mean anything.
    const pathname = String(req.url ?? '').split(/[?#]/)[0];
    if (!pathname.startsWith('/') || pathname.startsWith('//')) return send(res, 404, { ok: false, error: 'Not found.' });

    if (pathname.startsWith('/api/')) {
      if (!keyMatches(req.headers['x-queue-key'], key)) return send(res, 403, { ok: false, error: 'Missing or wrong key.' });
      if (pathname === '/api/queue') return send(res, 200, await shared('queue', readQueue));
      if (pathname === '/api/outside') return send(res, 200, await shared('outside', readOutside));
      if (pathname === '/api/here') return holdPresence(req, res);
      return send(res, 404, { ok: false, error: 'Not found.' });
    }

    if (pathname === '/favicon.ico') { // the browser asks for it by itself: an empty answer, no key, no file
      res.writeHead(204, SECURITY_HEADERS);
      return res.end();
    }

    const entry = PAGE_FILES.get(pathname); // exact names only: no decoding, no joining of request text
    if (!entry) return send(res, 404, { ok: false, error: 'Not found.' });
    let body;
    try { body = await readFile(join(pageDir, entry[0])); } catch { return send(res, 404, { ok: false, error: 'The page file is missing from this install.' }); }
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': entry[1], 'Content-Length': body.length });
    res.end(body);
  }

  // A window's presence: this response stays open until the window goes away.
  function holdPresence(req, res) {
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
    res.write('{"ok":true}\n');
    present.add(res);
    arm();
    res.on('close', () => { present.delete(res); arm(); });
  }

  // Idle rule: no window yet -> startMs; windows -> nothing; last one gone -> idleMs.
  let everHere = false;
  function arm() {
    if (ended) return;
    if (timer) { clearTimeout(timer); timer = null; }
    if (present.size > 0) { everHere = true; return; }
    const ms = everHere ? idleMs : startMs;
    timer = setTimeout(() => { close(); }, ms);
  }

  function close() {
    if (ended) return closed;
    ended = true;
    if (timer) { clearTimeout(timer); timer = null; }
    for (const r of present) { try { r.end(); } catch { /* gone */ } }
    present.clear();
    try { outside?.close?.(); } catch { /* best effort */ }
    server.close(() => resolveClosed());
    try { server.closeAllConnections(); } catch { /* old Node */ }
    return closed;
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      port = server.address().port;
      server.on('error', () => { /* a late socket error never stops the server */ });
      arm();
      const url = `http://127.0.0.1:${port}/`;
      resolve({ url, pageUrl: `${url}#k=${key}`, key, port, closed, close });
    });
  });
}
