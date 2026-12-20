// 0.36.22 review fixes in the queue core: what the end of a job leaves running under dry-run, the line for a refused cancel on a
// running row, an array as an action name, a one-token command over the cut, `.probe-*` debris, and two waiters replacing a stale
// fail-open turn together. Temporary folders and a stand-in page only.
import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { readFileSync, writeFileSync, existsSync, utimesSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { sweepLedger, claimFailOpenTurn } from '../scripts/ci-budget.mjs';
import { createActions } from '../scripts/lib/queue-app/actions.mjs';
import { maskCommand } from '../scripts/lib/queue-app/outside.mjs';
import { makeWorld } from './resource-queue-world.mjs';

const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'lib', 'queue-app', 'page', 'app.js');

// ---- the page, drawn against a small stand-in for the browser's document (the same stand-in as queue-app-steady.test.mjs) ----

function makeDom() {
  const rx = (sel) => sel.trim().split(/\s*>\s*|\s+/).map((part) => {
    const m = /^([a-z0-9]*)((?:\.[\w-]+)*)((?:\[[\w-]+="[^"]*"\])*)$/i.exec(part.replace(/^#/, ''));
    return { id: part.startsWith('#') ? part.slice(1) : null, tag: part.startsWith('#') ? '' : m[1], cls: (m[2] || '').split('.').filter(Boolean), attrs: [...(m[3] || '').matchAll(/\[([\w-]+)="([^"]*)"\]/g)] };
  });
  const hit = (n, q) => n.nodeType === 1 && (!q.tag || n.tagName === q.tag.toUpperCase()) && (!q.id || n.id === q.id) && q.cls.every((c) => n.className.split(/\s+/).includes(c))
    && q.attrs.every(([, k, v]) => (k.startsWith('data-') ? n.dataset[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] : n.getAttribute(k)) === v);
  const chain = (n, qs) => hit(n, qs[qs.length - 1]) && (qs.length === 1 || up(n.parentNode, qs.slice(0, -1)));
  const up = (n, qs) => { for (let a = n; a && a.nodeType === 1; a = a.parentNode) if (chain(a, qs)) return true; return false; };
  // Lists as a browser gives them: length, index, item and an iterator. A NodeList (querySelectorAll,
  // childNodes) also has forEach, keys, values and entries; an HTMLCollection (children) does not.
  // No find, map, filter or indexOf: the page must use Array.from first.
  class HtmlCollection {
    constructor(items) { items.forEach((x, i) => { this[i] = x; }); Object.defineProperty(this, 'length', { value: items.length }); Object.defineProperty(this, '_a', { value: items }); }
    item(i) { return this._a[i] || null; }
    [Symbol.iterator]() { return this._a[Symbol.iterator](); }
  }
  class NodeList extends HtmlCollection {
    forEach(f, t) { this._a.forEach((x, i) => f.call(t, x, i, this)); }
    keys() { return this._a.keys(); }
    values() { return this._a.values(); }
    entries() { return this._a.entries(); }
  }
  class Node {
    constructor(tag) { this.nodeType = tag === '#text' ? 3 : 1; this.tagName = tag.toUpperCase(); this._c = []; this.parentNode = null; this.dataset = {}; this.style = {}; this.attrs = {}; this.className = ''; this.id = ''; this.hidden = false; this._t = ''; this.listeners = {}; }
    get childNodes() { return new NodeList(this._c.slice()); }
    get children() { return new HtmlCollection(this._c.filter((c) => c.nodeType === 1)); }
    get firstChild() { return this._c[0] || null; }
    get lastChild() { return this._c[this._c.length - 1] || null; }
    get firstElementChild() { return this._c.find((c) => c.nodeType === 1) || null; }
    get previousElementSibling() { const c = this.parentNode ? this.parentNode._c.filter((x) => x.nodeType === 1) : []; return c[c.indexOf(this) - 1] || null; }
    get nextElementSibling() { const c = this.parentNode ? this.parentNode._c.filter((x) => x.nodeType === 1) : []; return c[c.indexOf(this) + 1] || null; }
    get classList() { return { contains: (c) => this.className.split(/\s+/).includes(c), add: (c) => { this.className = `${this.className} ${c}`.trim(); }, remove: (c) => { this.className = this.className.split(/\s+/).filter((x) => x !== c).join(' '); } }; }
    get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n === doc.documentElement; }
    get textContent() { return this.nodeType === 3 ? this._t : this._c.map((c) => c.textContent).join(''); }
    set textContent(v) { this.replaceChildren(...(v === '' ? [] : [doc.createTextNode(String(v))])); }
    appendChild(c) { return this.insertBefore(c, null); }
    append(...cs) { for (const c of cs) this.appendChild(typeof c === 'string' ? doc.createTextNode(c) : c); }
    insertBefore(c, ref) { if (c.parentNode) c.remove(); c.parentNode = this; const i = ref ? this._c.indexOf(ref) : -1; if (i < 0) this._c.push(c); else this._c.splice(i, 0, c); return c; }
    replaceChildren(...cs) { for (const c of this._c) c.parentNode = null; this._c = []; this.append(...cs); }
    remove() { if (this.parentNode) this.parentNode._c.splice(this.parentNode._c.indexOf(this), 1); this.parentNode = null; }
    after(c) { this.parentNode.insertBefore(c, this.nextSibling); }
    get nextSibling() { const c = this.parentNode._c; return c[c.indexOf(this) + 1] || null; }
    contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
    closest(sel) { const qs = rx(sel.split(',')[0]); for (let n = this; n && n.nodeType === 1; n = n.parentNode) if (chain(n, qs)) return n; return null; }
    querySelectorAll(sel) { const qs = rx(sel); const out = []; const walk = (n) => { for (const c of n._c) { if (c.nodeType === 1) { if (chain(c, qs)) out.push(c); walk(c); } } }; walk(this); return new NodeList(out); }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
    removeAttribute(k) { delete this.attrs[k]; }
    addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); }
    focus() { doc.activeElement = this; }
  }
  const doc = { listeners: {}, addEventListener() {}, title: '', visibilityState: 'visible', createElement: (t) => new Node(t), createTextNode: (t) => { const n = new Node('#text'); n._t = t; return n; } };
  doc.documentElement = new Node('html');
  doc.body = doc.documentElement; doc.activeElement = doc.body;
  const ids = {};
  doc.getElementById = (id) => {
    if (!ids[id]) { ids[id] = Object.assign(doc.createElement(['named', 'running', 'waiting', 'groups'].includes(id) ? 'ul' : id === 'outside' ? 'details' : 'p'), { id }); doc.documentElement.appendChild(ids[id]); }
    return ids[id];
  };
  return doc;
}
const job = (id, extra) => ({ id, label: `job ${id}`, project: 'proj', state: 'running', resources: { box: 2 }, session: 's', worktree: 'w', pid: 7, startedAt: 1000, queuedAt: 1000, idleMs: 500, actions: {}, ...extra });
const act = (label) => ({ ok: true, label });
const reading = (at) => ({
  ok: true, at, controls: { enabled: true, why: '' }, box: { capacity: 8, held: 2, lost: 0, free: 6 }, cpu: { busy: 3, cores: 8, outside: 1 }, full: null, named: [],
  running: [job('r1')],
  waiting: [
    job('w1', { state: 'waiting', position: 1, blockedBy: ['one', 'two'], canDrag: true, actions: { 'move-down': act('Move down'), pause: act('Pause'), front: { ok: false, why: 'It is first.' } } }),
    job('w2', { state: 'paused', position: 2, pausedBy: 'you', pausedUntil: 3600000, blockedBy: ['paused by you'], canDrag: true, actions: { resume: act('Resume') } }),
  ],
});
function boot(first, answers = {}, outside = null, opts = {}) {
  const clock = opts.clock || null; // { now }: the page's Date.now follows it
  const FakeDate = clock ? class extends Date { static now() { return clock.now; } } : Date;
  const doc = makeDom();
  const win = { scrolls: [], scrollBy(x, y) { win.scrolls.push(y); } };
  const timers = [];
  const posts = [];
  const state = { view: first, outside, here: opts.here || null };
  const fetch = async (path, opts2) => {
    if (path === '/api/here') return state.here ? state.here() : new Promise(() => {});
    if (state.down && path !== '/api/action') throw new Error('network');
    if (path === '/api/action') {
      const body = JSON.parse(opts2.body);
      posts.push(body);
      if (answers[body.action] === 'throw') throw new Error('no answer');
      if (answers[body.action] === 'unreadable') return { status: 502, ok: false, json: async () => { throw new Error('not json'); }, text: async () => '' };
      const out = typeof answers[body.action] === 'function' ? answers[body.action](body) : (answers[body.action] || { ok: true, message: 'Done.' });
      return { status: out.ok ? 200 : 409, ok: Boolean(out.ok), json: async () => out, text: async () => '' };
    }
    if (path === '/api/outside') state.outsideFetches = (state.outsideFetches || 0) + 1;
    if (path === '/api/queue') state.queueFetches = (state.queueFetches || 0) + 1;
    const body = path === '/api/queue' ? state.view : path === '/api/outside' && state.outside ? state.outside : { ok: false, error: 'not tested' };
    return { status: 200, ok: true, json: async () => body, text: async () => '' };
  };
  const sb = { module: { exports: {} }, document: doc, window: win, location: { hash: '', pathname: '/', search: '' }, history: { replaceState() {} }, sessionStorage: { getItem: () => '', setItem() {} },
    performance: { now: () => 0 }, fetch, Date: FakeDate, Map, Set, Math, Number, String, Array, Object, JSON, Promise, Boolean, console, clearTimeout() {}, setTimeout: (f) => timers.push(f) };
  runInNewContext(readFileSync(file, 'utf8'), sb, { filename: 'app.js' });
  const settle = () => new Promise((r) => setImmediate(r));
  const poll = async () => { timers.filter((f) => f.name === 'pollQueue').at(-1)(); await settle(); await settle(); };
  const pollOut = async () => { timers.filter((f) => f.name === 'pollOutside').at(-1)(); await settle(); await settle(); };
  const click = async (n) => { for (const f of n.listeners.click || []) f(); await settle(); await settle(); };
  return { doc, win, state, posts, settle, poll, pollOut, timers, click, wait: doc.getElementById('waiting') };
}

const cancelReading = (at, extra = {}) => {
  const r = reading(at);
  r.waiting[0].actions.cancel = act('Cancel');
  return { ...r, ...extra };
};
const btnOf = (li, text) => Array.from(li.querySelectorAll('button')).find((b) => b.textContent === text);

const runCtl = (extra = {}) => ({ can: { cancel: true, slow: true, normal: false }, why: {}, label: '', notes: [], cancelling: false, slowed: false, ...extra });

// ---- 1. dry-run: what it only logged is not ended when the wrapper's job closes ----

const WRAPPER = 9000;
const row = (pid, ppid, name, ct) => ({ pid, ppid, name, exe: `C:\\fake\\${name}`, cmd: name, creationTime: ct, memMb: 10 });
const procs = () => {
  const rt = { rows: [row(WRAPPER, 1, 'node.exe', 1000), row(9001, WRAPPER, 'node.exe', 2000)], kills: [] };
  rt.reapSeams = { table: () => rt.rows.map((r) => ({ ...r })), kill: (t) => { rt.kills.push(t.pid); return { ok: true }; } };
  return rt;
};

test('dry-run: a program the release only logged counts as spared, so the wrapper keeps it alive; policy off counts none', async () => {
  for (const [policy, want] of [['dry-run', true], ['off', false]]) {
    const w = makeWorld();
    try {
      const rt = procs();
      const lease = await w.acq({ box: 1, pid: WRAPPER, reap: { policy }, reapSeams: rt.reapSeams });
      lease.track();
      lease.release();
      assert.deepEqual(rt.kills, [], `${policy} stops nothing`);
      assert.equal(lease.sparedAtRelease > 0, want, `${policy}: sparedAtRelease ${lease.sparedAtRelease}`);
    } finally { w.done(); }
  }
});

// ---- 2. a refused cancel shows on the running row ----

test('a cancel refused with "started already": the line shows on the running row that has a lease id of its own', async () => {
  const clock = { now: 100000 };
  const t = boot(cancelReading(2000), { cancel: { ok: false, code: 'started', message: 'It has started already, so it was not cancelled.' } }, null, { clock });
  await t.settle();
  const row0 = t.wait.children[0];
  await t.click(row0.querySelector('.ctl-btns button[data-act="cancel"]'));
  await t.click(btnOf(row0, 'Cancel the job'));
  const started = cancelReading(4000);
  started.waiting = started.waiting.slice(1);
  started.running = [...started.running, job('lease-of-w1', { tid: 'w1', control: runCtl() })];
  t.state.view = started;
  await t.poll(); // held: the focus is on a button
  clock.now += 11000; // the hold lasts 10 s at most
  await t.poll();
  const r = Array.from(t.doc.getElementById('running').children).find((li) => li.dataset.key === 'lease-of-w1');
  assert.ok(r, 'the job is in the running list');
  assert.equal(r.querySelector('.ctl-msg').textContent, 'It has started already, so it was not cancelled.');
});

// ---- 3. small ones ----

test('an array is not an action name: ["cancel"] is refused and nothing is logged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-actions-'));
  try {
    const rows = [];
    const id = 'a'.repeat(12);
    writeFileSync(join(dir, `ticket-${id}.json`), JSON.stringify({ id, kind: 'run', label: 'job', createdAt: 1000, ctl: 1, position: 1 }));
    const a = createActions({ dir, readStatus: () => ({ ok: true, dir, queue: [{ id, kind: 'run', label: 'job', createdAt: 1000, ctl: 1, position: 1 }], resources: [] }), now: () => 5000, log: (r) => { rows.push(r); return true; } });
    for (const action of [['cancel'], ['cancel-run'], ['end'], { toString: 1 }]) {
      assert.deepEqual(await a.run({ action, id, queuedAt: 1000, label: 'job' }), { ok: false, code: 'bad-request', message: 'That action is not known.' }, JSON.stringify(action));
    }
    assert.deepEqual(rows, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a command line that is one token over 2000 characters masks to a marker, not an empty string; a normal long line is cut as before', () => {
  assert.equal(maskCommand('a'.repeat(2500)), '***');
  const long = `${'word '.repeat(600)}end`;
  const out = maskCommand(long);
  assert.ok(out.startsWith('word word'), out.slice(0, 20));
  assert.ok(out.length > 0 && out.length <= 300);
});

test('the sweep removes a stale .probe-* file and leaves a young one', () => {
  const w = makeWorld();
  try {
    const old = join(w.dir, '.probe-a1b2c3');
    const young = join(w.dir, '.probe-c3b2a1');
    writeFileSync(old, ''); writeFileSync(young, '');
    const past = new Date(Date.now() - 3_600_000);
    utimesSync(old, past, past);
    sweepLedger({ ...w.opts, now: () => Date.now() });
    assert.equal(existsSync(old), false, 'the old probe file is swept');
    assert.equal(existsSync(young), true, 'a young one may be in flight');
  } finally { w.done(); }
});

test('two waiters that replace a stale fail-open turn together: the second finds the first one\'s fresh marker and waits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-turn-'));
  try {
    const marker = join(dir, 'failopen.turn');
    writeFileSync(marker, JSON.stringify({ pid: 1, at: 1_000 })); // the stale marker both read
    let t = 1_000 + 120_000;
    // The second waiter reads the stale marker, then (while it checks the age) the first one replaces it with a fresh one.
    let calls = 0;
    const ctxB = { dir, pid: 2, now: () => { calls += 1; if (calls === 2) { writeFileSync(marker, JSON.stringify({ pid: 1, at: t })); } return t; } }; // call 1 is the marker text, call 2 the age check
    assert.equal(claimFailOpenTurn(ctxB), 'wait', 'the first waiter keeps its turn');
    assert.equal(JSON.parse(readFileSync(marker, 'utf8')).pid, 1, 'its marker is still the one in place');
    assert.deepEqual(readdirSync(dir), ['failopen.turn'], 'nothing is left aside');
    // A marker that really is stale is still replaced, once.
    writeFileSync(marker, JSON.stringify({ pid: 1, at: 1_000 }));
    assert.equal(claimFailOpenTurn({ dir, pid: 3, now: () => t }), 'go');
    assert.equal(JSON.parse(readFileSync(marker, 'utf8')).pid, 3);
    assert.equal(claimFailOpenTurn({ dir, pid: 4, now: () => t + 1000 }), 'wait');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
