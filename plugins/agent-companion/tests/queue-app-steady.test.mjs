// The queue page's two steadiness decisions (page/app.js, the `Steady` block at the top): when the "machine is full" line
// shows, and when a new reading waits instead of being drawn. The file is loaded without a browser: with no `document`
// it only exports the pure parts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import './isolate.mjs';

const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'lib', 'queue-app', 'page', 'app.js');
const sandbox = { module: { exports: {} } };
runInNewContext(readFileSync(file, 'utf8'), sandbox, { filename: 'app.js' });
const { stepFull, readingWaits, FULL_SHOW_AFTER, FULL_HIDE_AFTER, HOLD_MAX_MS } = sandbox.module.exports;

function run(readings, from) {
  let s = from || { shown: false, run: 0 };
  return readings.map((r) => { s = stepFull(s, r); return s.shown; });
}

test('the page loads without a browser and only exports the pure parts', () => {
  assert.equal(typeof stepFull, 'function');
  assert.equal(typeof readingWaits, 'function');
  assert.ok(FULL_SHOW_AFTER >= 2 && FULL_HIDE_AFTER >= 2, 'a line that shows or goes on one reading would flicker');
  assert.equal(HOLD_MAX_MS, 10000);
});

test('the full line shows only after a few readings in a row that say full', () => {
  assert.deepEqual(run([true, true, true, true]), [false, false, true, true]);
});

test('one reading that says full, or two apart, never shows the line', () => {
  assert.deepEqual(run([true, false, true, false, true, true, false]), [false, false, false, false, false, false, false]);
});

test('the full line goes only after a few readings in a row that say not full', () => {
  const on = { shown: true, run: 0 };
  assert.deepEqual(run([false, false, false, false], on), [true, true, false, false]);
});

test('a reading that says full again restarts the count to hide', () => {
  const on = { shown: true, run: 0 };
  assert.deepEqual(run([false, false, true, false, false, false], on), [true, true, true, true, true, false]);
});

test('a missing state counts as not shown', () => {
  const a = stepFull(undefined, false); // fields, not deepEqual: the object comes from another realm
  assert.equal(a.shown, false);
  assert.equal(a.run, 0);
  assert.equal(stepFull(null, true).shown, false);
});

const idle = { drag: false, pressed: false, hover: false, focus: false, since: null, now: 100000 };

test('a reading is drawn at once when nothing holds the list', () => {
  assert.equal(readingWaits(idle), false);
});

test('a drag or a press always holds the reading', () => {
  assert.equal(readingWaits({ ...idle, drag: true, since: 95000 }), true);
  assert.equal(readingWaits({ ...idle, drag: true, since: null }), true);
  assert.equal(readingWaits({ ...idle, pressed: true, since: 0 }), true);
});

test('the mouse over the buttons, or focus on one, holds a reading', () => {
  assert.equal(readingWaits({ ...idle, hover: true }), true);
  assert.equal(readingWaits({ ...idle, focus: true }), true);
  assert.equal(readingWaits({ ...idle, hover: true, lastMove: 95000 }), true);
});

test('a focus hold ends 10 s after the first reading that had to wait', () => {
  assert.equal(readingWaits({ ...idle, focus: true, since: 90001 }), true);
  assert.equal(readingWaits({ ...idle, focus: true, since: 90000 }), false);
});

test('a mouse hold ends once the mouse has rested 10 s, however long ago the first reading waited', () => {
  assert.equal(readingWaits({ ...idle, hover: true, since: 10000, lastMove: 95000 }), true);
  assert.equal(readingWaits({ ...idle, hover: true, since: 10000, lastMove: 90001 }), true);
  assert.equal(readingWaits({ ...idle, hover: true, since: 99000, lastMove: 90000 }), false);
});

test('a drag whose end never came lets a reading in after a minute', () => {
  assert.equal(readingWaits({ ...idle, drag: true, since: 100000 - 59000 }), true);
  assert.equal(readingWaits({ ...idle, drag: true, since: 100000 - 61000 }), false);
});

test('the longest wait can be given', () => {
  assert.equal(readingWaits({ ...idle, focus: true, since: 98000 }, 1000), false);
  assert.equal(readingWaits({ ...idle, focus: true, since: 99500 }, 1000), true);
});

// ---- the whole page, drawn against a small stand-in for the browser's document ----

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

test('the page draws a reading with running, waiting and paused jobs, and the same reading again', async () => {
  const doc = makeDom();
  const timers = [];
  const views = [reading(2000), reading(4000)];
  const fetch = async (path) => {
    if (path === '/api/here') return new Promise(() => {});
    const body = path === '/api/queue' ? views.shift() : { ok: false, error: 'not tested' };
    return { status: 200, ok: true, json: async () => body, text: async () => '' };
  };
  const sb = { module: { exports: {} }, document: doc, window: {}, location: { hash: '', pathname: '/', search: '' }, history: { replaceState() {} }, sessionStorage: { getItem: () => '', setItem() {} },
    performance: { now: () => 0 }, fetch, Date, Map, Set, Math, Number, String, Array, Object, JSON, Promise, Boolean, console, clearTimeout() {}, setTimeout: (f) => timers.push(f) };
  runInNewContext(readFileSync(file, 'utf8'), sb, { filename: 'app.js' });
  const settle = () => new Promise((r) => setImmediate(r));
  await settle();
  const wait = doc.getElementById('waiting');
  assert.equal(wait.children.length, 2, 'both waiting jobs are drawn');
  assert.equal(doc.getElementById('running').children.length, 1);
  assert.equal(doc.body.dataset.state, 'ok', 'the page left "loading"');
  const first = wait.children[0];
  const labels = Array.from(first.querySelectorAll('.ctl-btns button')).map((b) => b.textContent);
  assert.deepEqual(labels, ['Move down', 'Pause'], 'the first waiting job has its buttons');
  assert.equal(first.querySelector('details').children[1].className, 'ctl', 'the buttons come right after the heading');
  const paused = wait.children[1];
  assert.equal(paused.querySelector('dt.f-state').hidden, true, 'a paused job has no State line');
  const again = timers.find((f) => f.name === 'pollQueue');
  assert.ok(again, 'the next reading is scheduled');
  again();
  await settle();
  assert.equal(wait.children.length, 2, 'the same reading again leaves the rows in place');
  assert.equal(wait.children[0], first, 'the same row element is kept');
});

// ---- cancel and stop new jobs, against the same stand-in document ----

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

test('Cancel is the last button; it opens the question in the row with focus on "Keep it"', async () => {
  const t = boot(cancelReading(2000));
  await t.settle();
  const row = t.wait.children[0];
  const labels = Array.from(row.querySelectorAll('.ctl-btns button')).map((b) => b.textContent);
  assert.deepEqual(labels, ['Move down', 'Pause', 'Cancel'], 'Cancel comes last');
  assert.ok(row.querySelector('.ctl-btns button[data-act="cancel"]').className.split(/\s+/).includes('btn-cancel'));
  assert.equal(row.querySelector('.ctl-ask').hidden, true);
  await t.click(row.querySelector('.ctl-btns button[data-act="cancel"]'));
  assert.equal(row.querySelector('.ctl-ask').hidden, false);
  assert.equal(row.querySelector('.ctl-btns').hidden, true, 'the question takes the place of the buttons');
  assert.equal(row.querySelector('.ask-text').textContent, 'Cancel job w1? Its command will not run. The session that started it is told it was cancelled.');
  assert.equal(t.doc.activeElement.textContent, 'Keep it', 'focus is on the safe answer');
  assert.deepEqual(t.posts, [], 'nothing is sent by opening the question');
});

test('the question open survives a new reading, and the list holds still meanwhile', async () => {
  const t = boot(cancelReading(2000));
  await t.settle();
  const row = t.wait.children[0];
  await t.click(row.querySelector('.ctl-btns button[data-act="cancel"]'));
  t.state.view = cancelReading(4000, { waiting: [reading(4000).waiting[1], cancelReading(4000).waiting[0]] }); // order changed
  await t.poll();
  assert.equal(t.wait.children[0], row, 'the waiting list was not redrawn under the question');
  assert.equal(row.querySelector('.ctl-ask').hidden, false);
  assert.equal(t.doc.activeElement.textContent, 'Keep it');
});

test('"Keep it" and Escape both close the question and send nothing', async () => {
  const t = boot(cancelReading(2000));
  await t.settle();
  const row = t.wait.children[0];
  const open = () => t.click(row.querySelector('.ctl-btns button[data-act="cancel"]'));
  await open();
  await t.click(btnOf(row, 'Keep it'));
  assert.equal(row.querySelector('.ctl-ask').hidden, true);
  assert.equal(row.querySelector('.ctl-btns').hidden, false);
  await open();
  let stopped = false;
  row.querySelector('.ctl-ask').listeners.keydown[0]({ key: 'Escape', preventDefault() { stopped = true; }, stopPropagation() {} });
  assert.equal(stopped, true);
  assert.equal(row.querySelector('.ctl-ask').hidden, true);
  assert.deepEqual(t.posts, []);
});

test('"Cancel the job" sends the cancel and the row says "Asked to cancel" until a reading has no job', async () => {
  const t = boot(cancelReading(2000), { cancel: { ok: true, message: 'Cancelling.' } });
  await t.settle();
  const row = t.wait.children[0];
  await t.click(row.querySelector('.ctl-btns button[data-act="cancel"]'));
  await t.click(btnOf(row, 'Cancel the job'));
  assert.equal(t.posts.length, 1);
  assert.equal(t.posts[0].action, 'cancel');
  assert.equal(t.posts[0].id, 'w1');
  assert.equal(row.querySelector('.ctl-ask').hidden, true);
  assert.equal(row.querySelector('.mark').textContent, 'Asked to cancel');
  assert.equal(row.querySelector('.ctl-btns button[data-act="cancel"]'), null, 'no second cancel while it cancels');
  await t.poll();
  assert.equal(t.wait.children[0].querySelector('.mark').textContent, 'Asked to cancel');
  const gone = cancelReading(6000);
  gone.waiting = gone.waiting.slice(1);
  t.state.view = gone;
  await t.poll();
  assert.equal(t.wait.children.length, 2, 'the row goes with the reading that no longer has the job; its result line and the other job stay');
  assert.match(t.wait.children[0].querySelector('.end-msg').textContent, /^job w1 is gone\./);
});

test('a job that started meanwhile: the refusal shows in plain words and nothing is marked as cancelling', async () => {
  const t = boot(cancelReading(2000), { cancel: { ok: false, code: 'started', message: 'It has started already, so it was not cancelled.' } });
  await t.settle();
  const row = t.wait.children[0];
  await t.click(row.querySelector('.ctl-btns button[data-act="cancel"]'));
  await t.click(btnOf(row, 'Cancel the job'));
  assert.equal(row.querySelector('.fail').textContent, 'It has started already, so it was not cancelled.');
  assert.equal(row.querySelector('.ctl-msg').textContent, 'It has started already, so it was not cancelled.');
  assert.notEqual(row.querySelector('.mark').textContent, 'Cancelling');
  assert.equal(row.querySelector('.ctl-ask').hidden, true);
});

for (const code of ['busy', 'started', 'old-neighbour', 'bad-order', 'no-ctl']) {
  test(`a refused move (${code}) whose answer has no view leaves no button disabled and can be tried again`, async () => {
    const t = boot(cancelReading(2000), { 'move-down': { ok: false, code, message: `refused: ${code}` } });
    await t.settle();
    const row = t.wait.children[0];
    await t.click(row.querySelector('.ctl-btns button[data-act="move-down"]'));
    assert.equal(t.posts.length, 1);
    assert.equal(row.dataset.busy, undefined, 'the row is not busy any more');
    for (const b of row.querySelectorAll('button')) assert.equal(b.getAttribute('aria-disabled'), null, `${b.textContent} is not disabled`);
    assert.equal(row.querySelector('.fail').textContent, `refused: ${code}`);
    await t.click(row.querySelector('.ctl-btns button[data-act="move-down"]'));
    assert.equal(t.posts.length, 2, 'the button works again');
  });
}

test('a job that cannot be cancelled has no Cancel button and says why in the note', async () => {
  const r = reading(2000);
  r.waiting[0].actions.cancel = { ok: false, why: 'This job was queued by an older version.' };
  const t = boot(r);
  await t.settle();
  const row = t.wait.children[0];
  assert.equal(row.querySelector('.ctl-btns button[data-act="cancel"]'), null);
  assert.match(row.querySelector('.ctl-note').textContent, /older version/);
});

test('the strip says the stop, with its button; the "may still start" part shows only with notCovered', async () => {
  const until = new Date(2030, 0, 1, 18, 30).getTime();
  const t = boot(cancelReading(2000, { stop: { at: 1000, until, notCovered: 0 } }));
  await t.settle();
  const strip = t.doc.getElementById('strip');
  const text = t.doc.getElementById('strip-text').textContent;
  assert.match(text, /^New jobs are stopped until .*6:30.*\. Running jobs carry on\.$/);
  assert.equal(strip.dataset.mode, 'stop');
  assert.equal(t.doc.getElementById('strip-btn').hidden, false);
  assert.equal(t.doc.getElementById('stop-btn').attrs['aria-disabled'], 'true', 'a stop that is on is not asked again');
  t.state.view = cancelReading(4000, { stop: { at: 1000, until, notCovered: 2 } });
  await t.poll();
  assert.match(t.doc.getElementById('strip-text').textContent, /Running jobs carry on\. 2 waiting jobs can't be stopped from here and may still start\.$/);
  t.state.view = cancelReading(6000, { stop: { at: 1000, until, notCovered: 1 } });
  await t.poll();
  assert.match(t.doc.getElementById('strip-text').textContent, /Running jobs carry on\. 1 waiting job can't be stopped from here and may still start\.$/);
  t.state.view = cancelReading(8000);
  await t.poll();
  assert.equal(t.doc.getElementById('strip-text').textContent, 'There is room: waiting jobs start when their slots are free.');
  assert.equal(t.doc.getElementById('strip-btn').hidden, true);
  assert.equal(t.doc.getElementById('stop-btn').attrs['aria-disabled'], undefined);
});

test('the stop control sends the chosen time; "Let them start again" sends the unstop', async () => {
  const until = new Date(2030, 0, 1, 18, 30).getTime();
  const t = boot(cancelReading(2000), { stop: { ok: true, message: 'ok' } });
  await t.settle();
  assert.equal(t.doc.getElementById('stop-ctl').hidden, false);
  t.doc.getElementById('stop-for').value = '240';
  await t.click(t.doc.getElementById('stop-btn'));
  assert.deepEqual(t.posts[0], { action: 'stop', minutes: 240 });
  t.state.view = cancelReading(4000, { stop: { at: 1000, until, notCovered: 0 } });
  await t.poll();
  await t.click(t.doc.getElementById('strip-btn'));
  assert.deepEqual(t.posts[1], { action: 'unstop' });
});

test('a refused stop shows its words in the strip, in place', async () => {
  const t = boot(cancelReading(2000), { stop: { ok: false, code: 'busy', message: 'The queue is busy. Try again.' } });
  await t.settle();
  await t.click(t.doc.getElementById('stop-btn'));
  assert.equal(t.doc.getElementById('strip-text').textContent, 'The queue is busy. Try again.');
});

test('view only shows the stop but has no buttons for it or for cancel', async () => {
  const until = new Date(2030, 0, 1, 18, 30).getTime();
  const r = cancelReading(2000, { stop: { at: 1000, until, notCovered: 0 }, controls: { enabled: false, why: 'View only: the key is not set.' } });
  r.waiting = r.waiting.map((w) => ({ ...w, actions: undefined }));
  const t = boot(r);
  await t.settle();
  assert.match(t.doc.getElementById('strip-text').textContent, /^New jobs are stopped until/);
  assert.equal(t.doc.getElementById('strip-btn').hidden, true);
  assert.equal(t.doc.getElementById('stop-ctl').hidden, true);
  assert.equal(t.wait.children[0].querySelectorAll('.ctl-btns button').length, 0);
});


// ---- the small faults, and End for programs outside the queue ----

test('focus goes to the next row heading when a cancelled job leaves, else the one before, else the Waiting heading', async () => {
  const r = cancelReading(2000);
  const open = (t, row) => t.click(row.querySelector('.ctl-btns button[data-act="cancel"]'));
  const t = boot(r, { cancel: (b) => ({ ok: true, message: 'Cancelling.', view: { ...r, waiting: r.waiting.filter((j) => j.id !== b.id) } }) });
  await t.settle();
  await open(t, t.wait.children[0]);
  await t.click(t.wait.children[0].querySelector('button[data-ask="yes"]'));
  assert.equal(t.wait.children.length, 2, 'the result line and the next job');
  assert.equal(t.doc.activeElement, t.wait.children[1].querySelector('summary'), 'the next row heading, not the result line');
  // the last row: the one before is gone too, so the Waiting heading takes it
  const t2 = boot(r, { cancel: (b) => ({ ok: true, message: 'x', view: { ...r, waiting: r.waiting.filter((j) => j.id !== b.id && j.id !== 'w2') } }) });
  await t2.settle();
  await open(t2, t2.wait.children[0]);
  await t2.click(t2.wait.children[0].querySelector('button[data-ask="yes"]'));
  assert.equal(t2.wait.children.length, 1, 'only the result line');
  assert.equal(t2.doc.activeElement, t2.doc.getElementById('waiting-h'));
});

test('the stylesheet holds the spacing, outline and strip height the faults asked for', () => {
  const css = readFileSync(join(dirname(file), 'app.css'), 'utf8');
  assert.match(css, /\.ctl-ask \{ margin: 8px 0 10px; \}/);
  assert.match(css, /\.ctl-ask \.ask-text \{ margin: 0 0 6px;/);
  assert.match(css, /\.stop-ctl \.btn \{ border: 1px solid var\(--line\)/);
  assert.match(css, /\.strip \.strip-btn \{[^}]*margin: -1px 0 -1px 4px/);
  assert.match(css, /\.proc-head \.pstart[^{]*\{[^}]*white-space: normal/, 'a long start time wraps at 380 px');
  assert.match(css, /\.g-end \{ padding-top: 12px; \}/, 'the End button is clear of its heading');
  assert.match(css, /\.rows\.groups > li \{[^}]*overflow-x: clip/, 'the turned arrow adds no width');
});

const proc = (pid, extra = {}) => ({ pid, name: `p${pid}.exe`, cmd: 'x', cmdKnown: true, cores: 0.2, memMb: 100, startedAt: 1000 + pid, starterGone: false, startedBy: null, protected: false, why: null, ...extra });
const group = (key, procs, extra = {}) => ({ key, name: key.replace('app:', ''), kind: 'app', cores: 1, memMb: 500, count: procs.length, protected: false, protectedCount: procs.filter((p) => p.protected).length, why: null, hidden: 0, procs, ...extra });
const outsideView = (groups, at = 5000) => ({ ok: true, at, spanMs: 5000, cores: { total: 8, busy: 3, short: 0, queue: 0 }, groups });
const endBtn = (li, sel) => li.querySelector(`${sel} .end-btns button`);

test('End on a group with one protected process names it and sends only the others', async () => {
  const g = group('app:waiter', [proc(1), proc(2), proc(3, { protected: true, why: 'Windows needs it.' })]);
  const t = boot(reading(2000), { end: { ok: true, ended: 2, gone: 0, leftAlone: [], failed: [], freed: { cores: 0.4, memMb: 200 }, message: 'Ended 2 processes.' } }, outsideView([g]));
  await t.settle();
  const li = t.doc.getElementById('groups').children[0];
  await t.click(endBtn(li, '.g-end'));
  const ask = li.querySelector('.g-end .ask-text').textContent;
  assert.match(ask, /^End 2 of 3 processes of waiter\?/);
  assert.match(ask, /One is protected and stays: p3\.exe \(Windows needs it\.\)\./);
  assert.equal(t.doc.activeElement.textContent, 'Keep it', 'focus on the safe answer');
  assert.deepEqual(t.posts, []);
  await t.click(li.querySelector('.g-end button[data-ask="yes"]'));
  assert.deepEqual(t.posts, [{ action: 'end', group: 'app:waiter', items: [{ pid: 1, start: 1001 }, { pid: 2, start: 1002 }] }]);
  assert.equal(li.querySelector('.end-msg').textContent, 'Ended 2 processes. About 200 MB and 0.4 cores are free again.');
  assert.equal(t.state.outsideFetches, 2, 'a new outside reading was asked for at once');
});

test('a cut list says how many of how many; End on one process sends that one', async () => {
  const procs = Array.from({ length: 45 }, (_, i) => proc(i + 1, { cores: 1 - i / 100 }));
  const t = boot(reading(2000), {}, outsideView([group('app:big', procs)]));
  await t.settle();
  const li = t.doc.getElementById('groups').children[0];
  await t.click(endBtn(li, '.g-end'));
  assert.match(li.querySelector('.g-end .ask-text').textContent, /^End 40 of 45 processes of big\?.*shows only 40 of 45; the other 5 are not touched\./);
  await t.click(btnOf(li.querySelector('.g-end'), 'Keep it'));
  const one = Array.from(li.querySelectorAll('.p-end')).find((c) => c._pid === 2);
  await t.click(one.querySelector('.end-btns button'));
  assert.match(one.querySelector('.ask-text').textContent, /^End p2\.exe \(process 2\)\? It uses 100 MB of memory and 1 core now\. It stops at once/);
  await t.click(one.querySelector('button[data-ask="yes"]'));
  assert.deepEqual(t.posts, [{ action: 'end', group: 'app:big', items: [{ pid: 2, start: 1002 }] }]);
});

test('the End question survives a new reading, Escape and "Keep it" close it, and the outside list holds still meanwhile', async () => {
  const t = boot(reading(2000), {}, outsideView([group('app:a', [proc(1)]), group('app:b', [proc(2)])]));
  await t.settle();
  const list = t.doc.getElementById('groups');
  const li = list.children[0];
  await t.click(endBtn(li, '.g-end'));
  t.state.outside = outsideView([group('app:b', [proc(2)]), group('app:a', [proc(1)])], 9000);
  await t.pollOut();
  assert.equal(list.children[0], li, 'the list was not redrawn under the question');
  assert.equal(li.querySelector('.g-end .ctl-ask').hidden, false);
  li.querySelector('.g-end .ctl-ask').listeners.keydown[0]({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(li.querySelector('.g-end .ctl-ask').hidden, true);
  assert.equal(t.doc.activeElement, endBtn(li, '.g-end'));
  assert.equal(list.children[0], li, 'the keyboard is still on the End button, so the list still holds');
  t.doc.getElementById('groups').querySelector('summary').focus();
  for (const f of list.listeners.focusout) f();
  for (const f of t.timers.filter((x) => x.name === 'flushOutside')) f();
  await t.settle();
  assert.equal(list.children[0].dataset.key, 'app:b', 'the held reading is drawn once the keyboard has left');
  assert.deepEqual(t.posts, []);
});

test('the mouse resting on an End button holds the outside list still', async () => {
  const t = boot(reading(2000), {}, outsideView([group('app:a', [proc(1)]), group('app:b', [proc(2)])]));
  await t.settle();
  const list = t.doc.getElementById('groups');
  const first = list.children[0];
  const btn = endBtn(first, '.g-end');
  for (const f of list.listeners.mouseover) f({ target: btn });
  t.state.outside = outsideView([group('app:b', [proc(2)]), group('app:a', [proc(1)])], 9000);
  await t.pollOut();
  assert.equal(list.children[0], first, 'held while the mouse rests on the button');
  for (const f of list.listeners.mouseout) f({ target: btn, relatedTarget: null });
  assert.equal(list.children[0].dataset.key, 'app:b', 'drawn when the mouse leaves');
});

test('the result line shows in the row, and in a row of its own where the program was when it is gone, for 20 s', async () => {
  const ans = { ok: true, ended: 1, gone: 0, leftAlone: [], failed: [], freed: { cores: 0, memMb: 0 }, message: 'Ended 1 process.' };
  const t = boot(reading(2000), { end: ans }, outsideView([group('app:a', [proc(1)], { cores: 3 }), group('app:b', [proc(2)], { cores: 2 }), group('app:c', [proc(3)], { cores: 1 })]));
  await t.settle();
  const list = t.doc.getElementById('groups');
  const li = list.children[1];
  await t.click(endBtn(li, '.g-end'));
  t.state.outside = outsideView([group('app:a', [proc(1)], { cores: 3 }), group('app:c', [proc(3)], { cores: 1 })], 9000); // b is gone in the next reading
  await t.click(li.querySelector('.g-end button[data-ask="yes"]'));
  await t.settle();
  assert.deepEqual(keysOf(list), ['app:a', '__end-result__', 'app:c'], 'in the place the program had');
  const row = list.children[1];
  const msg = row.querySelector('.end-msg');
  assert.equal(msg.hidden, false);
  assert.equal(msg.textContent, 'Ended 1 process.');
  assert.equal(msg.getAttribute('role'), 'status');
  for (const f of t.timers.filter((x) => x.name === 'clearEndMsg')) f();
  assert.deepEqual(keysOf(list), ['app:a', 'app:c'], 'the row is gone after its time');
});

test('the result line shows in the program\'s row in the folded rest too, and the status line is polite', async () => {
  const ans = { ok: true, ended: 1, gone: 0, leftAlone: [], failed: [], freed: { cores: 0, memMb: 0 }, message: 'Ended 1 process.' };
  const small = group('app:tiny', [proc(1), proc(2)], { cores: 0.01, memMb: 10 });
  const t = boot(reading(2000), { end: ans }, outsideView([group('app:big', [proc(9)], { cores: 2 }), small]));
  await t.settle();
  const list = t.doc.getElementById('groups');
  const rest = list.children[1];
  rest.querySelector('details').open = true;
  const li = rest.querySelector('ul.groups').children[0];
  await t.click(btnOf(li.querySelector('.p-end'), 'End'));
  await t.click(li.querySelector('.p-end button[data-ask="yes"]'));
  const msg = li.querySelector('.end-msg');
  assert.equal(msg.hidden, false);
  assert.equal(msg.textContent, 'Ended 1 process.');
  assert.equal(msg.getAttribute('role'), 'status');
  assert.equal(list.children.length, 2, 'no extra row while the program is still there');
});

test('view only has no End button and no question', async () => {
  const r = { ...reading(2000), controls: { enabled: false, why: 'View only.' } };
  const t = boot(r, {}, outsideView([group('app:a', [proc(1)])]));
  await t.settle();
  const li = t.doc.getElementById('groups').children[0];
  assert.equal(li.querySelector('.g-end').hidden, true);
  assert.ok(Array.from(li.querySelectorAll('.p-end')).every((c) => c.hidden));
});

test('a protected process has no End button and says why', async () => {
  const t = boot(reading(2000), {}, outsideView([group('app:a', [proc(1), proc(2, { protected: true, why: 'Security software.' })])]));
  await t.settle();
  const li = t.doc.getElementById('groups').children[0];
  const c2 = Array.from(li.querySelectorAll('.p-end')).find((c) => c._pid === 2);
  assert.equal(c2.hidden, true);
  assert.equal(Array.from(li.querySelectorAll('.pprot')).find((x) => x.textContent).textContent, 'Protected: Security software.');
});

test('a process question takes focus on "Keep it", Escape closes it and lets the held reading in', async () => {
  const t = boot(reading(2000), {}, outsideView([group('app:a', [proc(1), proc(2)]), group('app:b', [proc(3)])]));
  await t.settle();
  const list = t.doc.getElementById('groups');
  const li = list.children[0];
  const one = Array.from(li.querySelectorAll('.p-end')).find((c) => c._pid === 2);
  await t.click(one.querySelector('.end-btns button'));
  assert.equal(t.doc.activeElement.textContent, 'Keep it', 'a process question puts focus on the safe answer');
  t.state.outside = outsideView([group('app:b', [proc(3)]), group('app:a', [proc(1), proc(2)])], 9000);
  await t.pollOut();
  assert.equal(list.children[0], li, 'held while the question is open');
  one.querySelector('.ctl-ask').listeners.keydown[0]({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(one.querySelector('.ctl-ask').hidden, true, 'Escape closes the question');
  assert.equal(t.doc.activeElement, one.querySelector('.end-btns button'), 'focus returns to the End button');
});

test('the stand-in lists are as strict as a browser: no find, map or filter on them', () => {
  const doc = makeDom();
  const ul = doc.getElementById('groups');
  ul.append(doc.createElement('li'));
  for (const l of [ul.children, ul.childNodes, ul.querySelectorAll('li')]) {
    assert.equal(l.length, 1);
    assert.equal(typeof l.find, 'undefined');
    assert.equal(typeof l.map, 'undefined');
    assert.equal(typeof l.filter, 'undefined');
    assert.equal(typeof l.item, 'function');
  }
  assert.equal(typeof ul.children.forEach, 'undefined', 'an HTMLCollection has no forEach');
  assert.equal(typeof ul.childNodes.forEach, 'function');
});

// ---- the outside list keeps its order while a program is open or the mouse is over it ----

const cg = (key, cores, memMb = 500, extra = {}) => group(key, [proc(key.length)], { cores, memMb, ...extra });
const keysOf = (list) => Array.from(list.children).map((li) => li.dataset.key);
const labelOf = (li) => li.querySelector('.label').textContent;

test('a program open: a new reading keeps the order, numbers change in place, new ones go last, gone ones leave', async () => {
  const t = boot(reading(2000), {}, outsideView([cg('app:a', 2), cg('app:b', 1.5), cg('app:c', 1)]));
  await t.settle();
  const list = t.doc.getElementById('groups');
  const b = list.children[1];
  b.querySelector('details').open = true;
  t.state.outside = outsideView([cg('app:c', 4), cg('app:d', 3), cg('app:b', 2.5), cg('app:a', 0.5, 500)], 9000);
  await t.pollOut();
  assert.deepEqual(keysOf(list), ['app:a', 'app:b', 'app:c', 'app:d'], 'same order, the new program last');
  assert.equal(list.children[1], b, 'the open row is the same element');
  assert.equal(b.querySelector('.gcores').textContent, '2.5 cores', 'the numbers changed in place');
  assert.match(t.doc.getElementById('outside-line').textContent, /The order is held while a program is open\.$/);
  t.state.outside = outsideView([cg('app:c', 4), cg('app:d', 3), cg('app:b', 2.5)], 12000);
  await t.pollOut();
  assert.deepEqual(keysOf(list), ['app:b', 'app:c', 'app:d'], 'a program that is gone leaves');
  b.querySelector('details').open = false;
  t.state.outside = outsideView([cg('app:c', 4), cg('app:d', 3), cg('app:b', 2.5)], 15000);
  await t.pollOut();
  assert.deepEqual(keysOf(list), ['app:c', 'app:d', 'app:b'], 'sorted again at the first reading after the last one closed');
  assert.doesNotMatch(t.doc.getElementById('outside-line').textContent, /order is held/);
});

test('the mouse over the list holds the order too, until it leaves', async () => {
  const t = boot(reading(2000), {}, outsideView([cg('app:a', 2), cg('app:b', 1)]));
  await t.settle();
  const list = t.doc.getElementById('groups');
  for (const f of list.listeners.mouseover) f({ target: list.children[0] });
  t.state.outside = outsideView([cg('app:b', 3), cg('app:a', 2)], 9000);
  await t.pollOut();
  assert.deepEqual(keysOf(list), ['app:a', 'app:b']);
  assert.doesNotMatch(t.doc.getElementById('outside-line').textContent, /order is held/, 'no program is open, so no note');
  for (const f of list.listeners.mouseleave) f({});
  t.state.outside = outsideView([cg('app:b', 3), cg('app:a', 2)], 12000);
  await t.pollOut();
  assert.deepEqual(keysOf(list), ['app:b', 'app:a']);
});

test('the folded rest keeps its members while held, and new programs join it', async () => {
  const small = (k, c = 0.01, m = 50) => cg(k, c, m);
  const t = boot(reading(2000), {}, outsideView([cg('app:a', 2), small('app:x'), small('app:y')]));
  await t.settle();
  const list = t.doc.getElementById('groups');
  assert.equal(list.children.length, 2, 'one program and the folded rest');
  list.children[0].querySelector('details').open = true;
  t.state.outside = outsideView([cg('app:a', 2), cg('app:x', 3, 900), small('app:y'), small('app:z')], 9000);
  await t.pollOut();
  assert.equal(list.children.length, 2, 'x grew big but stays in the rest while held');
  const rest = list.children[1];
  assert.deepEqual(keysOf(rest.querySelector('ul.groups')), ['app:x', 'app:y', 'app:z']);
  list.children[0].querySelector('details').open = false;
  t.state.outside = outsideView([cg('app:a', 2), cg('app:x', 3, 900), small('app:y'), small('app:z')], 12000);
  await t.pollOut();
  assert.deepEqual(keysOf(list).slice(0, 2), ['app:x', 'app:a'], 'x gets its own row at the next free reading');
});

test('the open row keeps its place on screen when rows above it leave', async () => {
  const t = boot(reading(2000), {}, outsideView([cg('app:a', 3), cg('app:b', 2), cg('app:c', 1)]));
  await t.settle();
  const list = t.doc.getElementById('groups');
  const b = list.children[1];
  b.querySelector('details').open = true;
  b.getBoundingClientRect = () => ({ top: 100 * Array.from(list.children).indexOf(b) });
  t.state.outside = outsideView([cg('app:b', 2), cg('app:c', 1)], 9000);
  await t.pollOut();
  assert.deepEqual(keysOf(list), ['app:b', 'app:c']);
  assert.deepEqual(t.win.scrolls, [-100], 'the page scrolled by the difference');
});

test('the processes of an open program keep their order too', async () => {
  const g = (a, b) => group('app:a', [proc(1, { cores: a }), proc(2, { cores: b })]);
  const t = boot(reading(2000), {}, outsideView([g(0.9, 0.1)]));
  await t.settle();
  const li = t.doc.getElementById('groups').children[0];
  li.querySelector('details').open = true;
  t.state.outside = outsideView([g(0.1, 0.9)], 9000);
  await t.pollOut();
  assert.deepEqual(keysOf(li.querySelector('.procs')), ['1', '2']);
});

test('a shared runtime group has no End for the group, says why, and keeps End on each process', async () => {
  const g = group('app:node.js', [proc(1), proc(2)], { name: 'Node.js', shared: true });
  const t = boot(reading(2000), {}, outsideView([g, group('app:other', [proc(5)])]));
  await t.settle();
  const [li, other] = Array.from(t.doc.getElementById('groups').children);
  assert.equal(li.querySelector('.g-end').hidden, true);
  assert.equal(li.querySelector('.g-shared').hidden, false);
  assert.equal(li.querySelector('.g-shared').textContent, 'These are separate programs that all run on Node.js. End them one by one.');
  assert.ok(Array.from(li.querySelectorAll('.p-end')).every((c) => !c.hidden), 'each process keeps its End');
  assert.equal(other.querySelector('.g-end').hidden, false);
  assert.equal(other.querySelector('.g-shared').hidden, true);
});

test('after an End the ended processes leave at once; the ones the answer names stay with the reason; counts and sums go down', async () => {
  const procs = [proc(1, { cores: 0.3, memMb: 100 }), proc(2, { cores: 0.3, memMb: 100 }), proc(3, { cores: 0.2, memMb: 50 }), proc(4, { cores: 0.1, memMb: 50 })];
  const g = group('app:waiter', procs, { cores: 0.9, memMb: 300 });
  const answer = { ok: true, ended: 2, gone: 0, leftAlone: [{ pid: 3, name: 'p3.exe', why: 'Its number now belongs to another program than the one shown.' }], failed: [{ pid: 4, name: 'p4.exe', error: 'Access is denied.' }],
    freed: { cores: 0.6, memMb: 200 }, message: 'Ended 2 processes. 1 was left alone: p3.exe. Could not end: p4.exe.' };
  const t = boot(reading(2000), { end: answer }, outsideView([g]));
  await t.settle();
  const li = t.doc.getElementById('groups').children[0];
  t.state.outside = null; // the next reading is not answered: only the page's own update counts here
  await t.click(endBtn(li, '.g-end'));
  await t.click(li.querySelector('.g-end button[data-ask="yes"]'));
  const rows = Array.from(li.querySelectorAll('.procs > li'));
  assert.deepEqual(rows.map((r) => r.querySelector('.ppid').textContent), ['process 3', 'process 4']);
  assert.equal(rows[0].querySelector('.pnote').hidden, false);
  assert.match(rows[0].querySelector('.pnote').textContent, /belongs to another program/);
  assert.match(rows[1].querySelector('.pnote').textContent, /Access is denied/);
  assert.equal(li.querySelector('.project').textContent, '2 processes');
  assert.equal(li.querySelector('.gcores').textContent, '0.3 cores');
  assert.equal(li.querySelector('.time').textContent, '100 MB');
});

test('an End that took out every process of a group removes the group row at once', async () => {
  const t = boot(reading(2000), { end: { ok: true, ended: 1, gone: 0, leftAlone: [], failed: [], freed: { cores: 0, memMb: 0 }, message: 'Ended 1 process.' } }, outsideView([group('app:a', [proc(1)]), group('app:b', [proc(2)])]));
  await t.settle();
  const li = t.doc.getElementById('groups').children[0];
  await t.click(endBtn(li, '.g-end'));
  t.state.outside = null; // no new reading answers: the page's own update must do it
  await t.click(li.querySelector('.g-end button[data-ask="yes"]'));
  assert.deepEqual(keysOf(t.doc.getElementById('groups')), ['__end-result__', 'app:b'], 'the group row is gone; its result takes its place');
});

// ---------------------------------------------------------------- running rows: Slow down, Normal speed, Cancel
const CAN = { cancel: true, slow: true, normal: false };
const runCtl = (extra = {}) => ({ can: CAN, why: {}, label: '', notes: [], cancelling: false, slowed: false, ...extra });
const runReading = (at, control = runCtl(), extra = {}) => {
  const r = reading(at);
  r.running = [job('r1', { control }), job('r2', { startedAt: 1500, control: runCtl() })];
  return { ...r, ...extra };
};
const rec = (id, extra = {}) => ({ id, kind: 'run', startedAt: 1000, queuedAt: null, label: `job ${id}`, at: 5000, how: 'ended', spared: [], sparedMore: 0, left: [], leftMore: 0, ...extra });
const runKeep = (row) => Array.from(row.querySelectorAll('.ctl-ask button')).find((b) => b.textContent === 'Keep it running');
const esc = (row) => row.querySelector('.ctl-ask').listeners.keydown[0]({ key: 'Escape', preventDefault() {}, stopPropagation() {} });

test('a running job offers Slow down with its line, and Cancel last', async () => {
  const t = boot(runReading(2000));
  await t.settle();
  const row = t.doc.getElementById('running').children[0];
  assert.deepEqual(Array.from(row.querySelectorAll('.ctl-btns button')).map((b) => b.textContent), ['Slow down', 'Cancel']);
  assert.equal(row.querySelector('.ctl-hint').textContent, 'It keeps running with very little processor time and keeps its place in the queue.');
});

test('the question of a running job opens with focus on "Keep it running", survives a poll, and Escape closes it', async () => {
  const t = boot(runReading(2000));
  await t.settle();
  const row = t.doc.getElementById('running').children[0];
  await t.click(row.querySelector('.ctl-btns button[data-act="cancel-run"]'));
  assert.equal(row.querySelector('.ctl-ask').hidden, false);
  assert.equal(row.querySelector('.ask-text').textContent, 'Cancel job r1? Everything it started ends now, except programs other jobs may use. Its work so far is lost.');
  assert.equal(t.doc.activeElement.textContent, 'Keep it running');
  assert.deepEqual(Array.from(row.querySelectorAll('.ask-btns button')).map((b) => b.textContent), ['Cancel the job', 'Keep it running']);
  t.state.view = runReading(4000);
  await t.poll();
  assert.equal(row.querySelector('.ctl-ask').hidden, false, 'a poll leaves the question open');
  assert.equal(t.doc.activeElement.textContent, 'Keep it running', 'and the focus where it was');
  esc(row);
  assert.equal(row.querySelector('.ctl-ask').hidden, true);
  assert.deepEqual(t.posts, []);
  assert.ok(runKeep(row));
});

test('the question goes when the job ends', async () => {
  const t = boot(runReading(2000));
  await t.settle();
  const run = t.doc.getElementById('running');
  await t.click(run.children[0].querySelector('.ctl-btns button[data-act="cancel-run"]'));
  const gone = runReading(4000);
  gone.running = gone.running.slice(1);
  t.state.view = gone;
  await t.poll();
  assert.equal(run.children.length, 2, 'an open question holds the list, as for a waiting job');
  const real = Date.now;
  Date.now = () => real() + 11000; // past the longest hold
  try { await t.poll(); } finally { Date.now = real; }
  assert.equal(run.children.length, 1);
  assert.equal(run.children[0].dataset.key, 'r2');
  assert.equal(run.children[0].querySelector('.ctl-ask').hidden, true);
});

test('Slow down is sent with the job, and a slowed job shows its label in the closed row and offers Normal speed', async () => {
  const t = boot(runReading(2000), { 'slow-run': { ok: true, message: 'Slowed down.' }, 'normal-run': { ok: true, message: 'Back to normal speed.' } });
  await t.settle();
  const run = t.doc.getElementById('running');
  await t.click(run.children[0].querySelector('.ctl-btns button[data-act="slow-run"]'));
  assert.equal(t.posts[0].action, 'slow-run');
  assert.equal(t.posts[0].id, 'r1');
  assert.equal(t.posts[0].startedAt, 1000);
  t.state.view = runReading(4000, runCtl({ can: { cancel: true, slow: false, normal: true }, label: 'Slowed down', slowed: true }));
  await t.poll();
  const row = run.children[0];
  assert.equal(row.querySelector('summary .mark').textContent, 'Slowed down', 'the label is in the closed row');
  assert.deepEqual(Array.from(row.querySelectorAll('.ctl-btns button')).map((b) => b.textContent), ['Normal speed', 'Cancel']);
  assert.equal(row.querySelector('.ctl-hint'), null);
  await t.click(row.querySelector('.ctl-btns button[data-act="normal-run"]'));
  assert.equal(t.posts[1].action, 'normal-run');
});

test('after Cancel the row says Cancelling with no buttons; the answer stays in the row and in a row of its own after the job has gone', async () => {
  const t = boot(runReading(2000), { 'cancel-run': { ok: true, message: 'The job is being cancelled.' } });
  await t.settle();
  const run = t.doc.getElementById('running');
  const row = run.children[0];
  await t.click(row.querySelector('.ctl-btns button[data-act="cancel-run"]'));
  await t.click(Array.from(row.querySelectorAll('.ctl-ask button')).find((b) => b.textContent === 'Cancel the job'));
  assert.equal(t.posts[0].action, 'cancel-run');
  assert.equal(row.querySelector('summary .mark').textContent, 'Asked to cancel', 'asked, not yet confirmed by a reading');
  assert.equal(row.querySelectorAll('.ctl-btns button').length, 0);
  assert.match(row.querySelector('.ctl-msg').textContent, /^Asked to cancel\./);
  t.state.view = runReading(4000, runCtl({ cancelling: true, label: 'Cancelling', can: { cancel: false, slow: false, normal: false } }));
  await t.poll();
  assert.equal(run.children[0].querySelector('summary .mark').textContent, 'Cancelling');
  assert.equal(run.children[0].querySelectorAll('.ctl-btns button').length, 0);
  assert.equal(run.children[0].querySelector('.ctl-msg').textContent, '', 'the ask line goes away once a reading shows the job cancelling');
  const gone = runReading(6000);
  gone.running = gone.running.slice(1);
  gone.cancels = [rec('r1')];
  t.state.view = gone;
  await t.poll();
  assert.equal(run.children.length, 2);
  assert.equal(run.children[0].querySelector('.end-msg').textContent, 'job r1 was cancelled. Everything it started has ended.', 'where the job was, readable, with its name');
  assert.equal(run.children[0].querySelector('.end-msg').dataset.plain, '1', 'no "Done:" in front');
  assert.equal(run.children[0].querySelector('.end-msg').hidden, false);
  assert.equal(run.children[1].dataset.key, 'r2');
  t.timers.filter((f) => f.name === 'clearResult').at(-1)();
  assert.equal(run.children.length, 1, 'it goes after its time');
});

test('a job that cannot be controlled shows its sentence and no buttons', async () => {
  const t = boot(runReading(2000, runCtl({ can: { cancel: false, slow: false, normal: false }, why: { cancel: 'This job cannot be stopped from here.', slow: 'This job cannot be stopped from here.' } })));
  await t.settle();
  const row = t.doc.getElementById('running').children[0];
  assert.equal(row.querySelectorAll('.ctl-btns button').length, 0);
  assert.equal(row.querySelector('.ctl-note').textContent, 'This job cannot be stopped from here.');
});

test('what a cancel left running is said in the row', async () => {
  const t = boot(runReading(2000, runCtl({ notes: ['Gradle keeps running; other jobs may use it.'] })));
  await t.settle();
  assert.equal(t.doc.getElementById('running').children[0].querySelector('.ctl-note').textContent, 'Gradle keeps running; other jobs may use it.');
});

test('view only has no running buttons', async () => {
  const t = boot(runReading(2000, runCtl(), { controls: { enabled: false, why: 'View only.' } }));
  await t.settle();
  const row = t.doc.getElementById('running').children[0];
  assert.equal(row.querySelectorAll('.ctl-btns button').length, 0);
  assert.equal(row.querySelector('.ctl-note').textContent, 'View only.');
});

// ---------------------------------------------------------------- queue page polish
test('a cancelled running job that left something alone says so in its result line, with its name', async () => {
  const t = boot(runReading(2000), { 'cancel-run': { ok: true, message: 'Cancelling. Everything it started is being ended now.' } });
  await t.settle();
  const run = t.doc.getElementById('running');
  const row = run.children[0];
  await t.click(row.querySelector('.ctl-btns button[data-act="cancel-run"]'));
  await t.click(Array.from(row.querySelectorAll('.ctl-ask button')).find((b) => b.textContent === 'Cancel the job'));
  assert.match(row.querySelector('.ctl-msg').textContent, /^Asked to cancel\./, 'while it runs out the line says only that it was asked');
  t.state.view = runReading(4000, runCtl({ cancelling: true, label: 'Cancelling', can: { cancel: false, slow: false, normal: false }, notes: ['Gradle keeps running; other jobs may use it.', 'Still running: node.'] }));
  await t.poll();
  const gone = runReading(6000);
  gone.running = gone.running.slice(1);
  gone.cancels = [rec('r1', { spared: ['Gradle'] })];
  t.state.view = gone;
  await t.poll();
  assert.equal(run.children[0].querySelector('.end-msg').textContent, 'job r1 was cancelled. Gradle keeps running; other jobs may use it.');
});

test('a cancelled waiting job names itself in the line', async () => {
  const t = boot(cancelReading(2000), { cancel: { ok: true, message: 'Cancelling. Its command will not run, and the session that started it is told it was cancelled.' } });
  await t.settle();
  const row = t.wait.children[0];
  await t.click(row.querySelector('.ctl-btns button[data-act="cancel"]'));
  await t.click(btnOf(row, 'Cancel the job'));
  assert.match(row.querySelector('.ctl-msg').textContent, /^Asked to cancel\./, 'not "was cancelled" before a reading has no ticket');
});

test('a cancel that was refused by the job: the reason shows and Cancel is offered again; a new click is a new request', async () => {
  const t = boot(runReading(2000), { 'cancel-run': { ok: true, message: 'Cancelling.' } });
  await t.settle();
  const run = t.doc.getElementById('running');
  const row = run.children[0];
  await t.click(row.querySelector('.ctl-btns button[data-act="cancel-run"]'));
  await t.click(btnOf(row, 'Cancel the job'));
  assert.equal(row.querySelector('summary .mark').textContent, 'Asked to cancel');
  const refused = (at) => runReading(at, runCtl({ notes: ['Its processes could not be read. Nothing was ended.'] }));
  for (const at of [4000, 5000]) { t.state.view = refused(at); await t.poll(); }
  assert.equal(run.children[0].querySelector('summary .mark').textContent, 'Asked to cancel', 'a short grace: the wrapper may not have answered yet');
  t.state.view = refused(7000);
  await t.poll();
  const r = run.children[0];
  assert.equal(r.querySelector('summary .mark').textContent, '', 'no mark once the readings say it is not being cancelled');
  assert.ok(r.querySelector('.ctl-btns button[data-act="cancel-run"]'), 'Cancel is offered again');
  assert.equal(r.querySelector('.ctl-note').textContent, 'Its processes could not be read. Nothing was ended.');
  assert.match(r.querySelector('.ctl-msg').textContent, /not cancelled/i);
  await t.click(r.querySelector('.ctl-btns button[data-act="cancel-run"]'));
  await t.click(btnOf(r, 'Cancel the job'));
  assert.equal(t.posts.length, 2, 'the second click is a new request');
});

test('a reading that showed the job cancelling and then not drops the mark at once', async () => {
  const t = boot(runReading(2000), { 'cancel-run': { ok: true, message: 'Cancelling.' } });
  await t.settle();
  const run = t.doc.getElementById('running');
  const row = run.children[0];
  await t.click(row.querySelector('.ctl-btns button[data-act="cancel-run"]'));
  await t.click(btnOf(row, 'Cancel the job'));
  t.state.view = runReading(4000, runCtl({ cancelling: true, label: 'Cancelling', can: { cancel: false, slow: false, normal: false } }));
  await t.poll();
  assert.equal(run.children[0].querySelector('summary .mark').textContent, 'Cancelling', 'a reading confirmed it');
  t.state.view = runReading(5000);
  await t.poll();
  assert.equal(run.children[0].querySelector('summary .mark').textContent, '');
  assert.ok(run.children[0].querySelector('.ctl-btns button[data-act="cancel-run"]'));
});

test('a job that is gone with no record of a cancel says so, and does not claim it was cancelled', async () => {
  const t = boot(runReading(2000), { 'cancel-run': { ok: true, message: 'Cancelling.' } });
  await t.settle();
  const run = t.doc.getElementById('running');
  const row = run.children[0];
  await t.click(row.querySelector('.ctl-btns button[data-act="cancel-run"]'));
  await t.click(btnOf(row, 'Cancel the job'));
  const gone = runReading(4000);
  gone.running = gone.running.slice(1);
  t.state.view = gone;
  await t.poll();
  const text = run.children[0].querySelector('.end-msg').textContent;
  assert.equal(text, 'job r1 is gone. The queue has no record of a cancel, so it finished on its own or its session ended.');
  assert.doesNotMatch(text, /was cancelled|Everything it started has ended/);
});

test('a waiting job whose ticket is still there after several readings is offered Cancel again', async () => {
  const t = boot(cancelReading(2000), { cancel: { ok: true, message: 'Cancelling.' } });
  await t.settle();
  const row = t.wait.children[0];
  await t.click(row.querySelector('.ctl-btns button[data-act="cancel"]'));
  await t.click(btnOf(row, 'Cancel the job'));
  for (const at of [3000, 4000, 5000]) { t.state.view = cancelReading(at); await t.poll(); }
  const r = t.wait.children[0];
  assert.equal(r.querySelector('.mark').textContent, '');
  assert.ok(r.querySelector('.ctl-btns button[data-act="cancel"]'), 'Cancel is offered again');
  assert.match(r.querySelector('.ctl-msg').textContent, /still waiting/);
});

test('a waiting job that started meanwhile: the running row says it is running now and can be cancelled there', async () => {
  const t = boot(cancelReading(2000), { cancel: { ok: true, message: 'Cancelling.' } });
  await t.settle();
  const row = t.wait.children[0];
  await t.click(row.querySelector('.ctl-btns button[data-act="cancel"]'));
  await t.click(btnOf(row, 'Cancel the job'));
  const started = cancelReading(4000);
  started.waiting = started.waiting.slice(1);
  started.running = [...started.running, job('w1', { control: runCtl() })];
  t.state.view = started;
  await t.poll();
  const r = Array.from(t.doc.getElementById('running').children).find((li) => li.dataset.key === 'w1');
  assert.ok(r, 'the job is in the running list');
  assert.match(r.querySelector('.ctl-msg').textContent, /running now.*cancelled here/);
  assert.equal(r.querySelector('summary .mark').textContent, '');
  assert.ok(r.querySelector('.ctl-btns button[data-act="cancel-run"]'));
});

test('a waiting job that started meanwhile under its own lease id: found by the ticket id it carries', async () => {
  const t = boot(cancelReading(2000), { cancel: { ok: true, message: 'Cancelling.' } });
  await t.settle();
  const row = t.wait.children[0];
  await t.click(row.querySelector('.ctl-btns button[data-act="cancel"]'));
  await t.click(btnOf(row, 'Cancel the job'));
  const started = cancelReading(4000);
  started.waiting = started.waiting.slice(1);
  started.running = [...started.running, job('lease-of-w1', { tid: 'w1', control: runCtl() })];
  t.state.view = started;
  await t.poll();
  const r = Array.from(t.doc.getElementById('running').children).find((li) => li.dataset.key === 'lease-of-w1');
  assert.ok(r, 'the job is in the running list');
  assert.match(r.querySelector('.ctl-msg').textContent, /running now.*cancelled here/);
});

test('a job with only named slots shows the names and no "no slots"; "no slots" stays where there is neither', async () => {
  const r = reading(2000);
  r.running = [job('r1', { resources: { gpu: 1 } }), job('r2', { resources: { box: 2, gpu: 1 } }), job('r3', { resources: {} })];
  const t = boot(r);
  await t.settle();
  const run = t.doc.getElementById('running');
  const at = (i) => ({ count: run.children[i].querySelector('.slotcount').textContent, tag: run.children[i].querySelector('summary .tag').textContent });
  assert.deepEqual(at(0), { count: '', tag: 'gpu' });
  assert.deepEqual(at(1), { count: '2 slots', tag: 'gpu' });
  assert.equal(at(2).count, 'no slots');
});

test('the handle stays on the top line and a tag that holds a sentence wraps (rules present)', () => {
  const css = readFileSync(join(dirname(file), 'app.css'), 'utf8');
  assert.match(css, /\.row-actions \{[^}]*align-items: flex-start[^}]*align-self: start/, 'the handle is not centred down the row');
  assert.match(css, /\.proc-head \.pprot[^{]*\{[^}]*white-space: normal[^}]*overflow-wrap: anywhere/, 'the protected note wraps');
  assert.match(css, /\.end-msg\[data-plain="1"\]::before \{ content: none/);
  assert.match(css, /\.end-why\[hidden\]/);
});

const endCtls = (li) => Array.from(li.querySelectorAll('.end-ctl'));
const endShown = (li) => endCtls(li).filter((c) => !c.hidden && !c.querySelector('.end-btns').hidden);

test('End off: no End button anywhere, and the reason once at the top of the outside list', async () => {
  const g = group('app:waiter', [proc(1), proc(2)]);
  const t = boot(reading(2000, { }), {}, outsideView([g, group('app:other', [proc(3)])]));
  t.state.view = { ...reading(2000), controls: { enabled: true, why: '', endEnabled: false, endWhy: 'Ending programs is off here.', endOnly: null } };
  await t.settle();
  await t.poll();
  await t.pollOut();
  const list = t.doc.getElementById('groups');
  for (const li of Array.from(list.children)) assert.equal(endShown(li).length, 0);
  assert.equal(t.doc.getElementById('end-why').textContent, 'Ending programs is off here.');
  assert.equal(t.doc.getElementById('end-why').hidden, false);
});

test('End on: the reason line stays empty and hidden', async () => {
  const t = boot(reading(2000), {}, outsideView([group('app:waiter', [proc(1)])]));
  await t.settle();
  assert.equal(t.doc.getElementById('end-why').hidden, true);
  assert.ok(endShown(t.doc.getElementById('groups').children[0]).length > 0);
});

test('endOnly: End only on processes of that file name; the group End only where every process has it', async () => {
  const mixed = group('app:mixed', [proc(1, { name: 'trial.exe' }), proc(2, { name: 'other.exe' })]);
  const pure = group('app:pure', [proc(3, { name: 'Trial.exe' }), proc(4, { name: 'trial.exe' })]);
  const t = boot(reading(2000), {}, outsideView([mixed, pure]));
  t.state.view = { ...reading(2000), controls: { enabled: true, why: '', endEnabled: true, endWhy: '', endOnly: 'trial.exe' } };
  await t.settle();
  await t.poll();
  await t.pollOut();
  const list = t.doc.getElementById('groups');
  const li = (key) => Array.from(list.children).find((x) => x.dataset.key === key);
  const per = (l) => Array.from(l.querySelectorAll('.p-end')).map((c) => [c._pid, !c.hidden]);
  assert.deepEqual(per(li('app:mixed')), [[1, true], [2, false]]);
  assert.equal(li('app:mixed').querySelector('.g-end').hidden, true, 'one process has no End: the group has none');
  assert.deepEqual(per(li('app:pure')), [[3, true], [4, true]]);
  assert.equal(li('app:pure').querySelector('.g-end').hidden, false);
});

// ---------------------------------------------------------------- after End: a stale reading does not bring the ended ones back
const endOk = (n) => ({ ok: true, ended: n, gone: 0, leftAlone: [], failed: [], freed: { cores: 0, memMb: 0 }, message: `Ended ${n} process${n === 1 ? '' : 'es'}.` });
const askEnd = async (t, li, sel) => { await t.click(endBtn(li, sel)); await t.click(li.querySelector(`${sel} button[data-ask="yes"]`)); };

test('a stale reading after End for a whole group does not bring it back, and the result line stays', async () => {
  const stale = () => outsideView([group('app:a', [proc(1), proc(2)]), group('app:b', [proc(3)])], 1);
  const t = boot(reading(2000), { end: endOk(2) }, stale());
  await t.settle();
  const li = t.doc.getElementById('groups').children[0];
  await askEnd(t, li, '.g-end'); // the answer comes, then the same older reading is served again
  assert.deepEqual(keysOf(t.doc.getElementById('groups')), ['__end-result__', 'app:b']);
  await t.pollOut();
  assert.deepEqual(keysOf(t.doc.getElementById('groups')), ['__end-result__', 'app:b'], 'the stale reading still has app:a; it stays out');
  assert.equal(t.doc.getElementById('outside-count').textContent, '1');
  // a reading without it: the page forgets it was ended
  t.state.outside = outsideView([group('app:b', [proc(3)])], 1);
  await t.pollOut();
  assert.deepEqual(keysOf(t.doc.getElementById('groups')), ['__end-result__', 'app:b']);
});

test('a stale reading after End for one process takes it out, with the count and sums lowered', async () => {
  const stale = () => outsideView([group('app:a', [proc(1, { cores: 0.3, memMb: 100 }), proc(2, { cores: 0.3, memMb: 100 })], { cores: 0.6, memMb: 200 })], 1);
  const t = boot(reading(2000), { end: endOk(1) }, stale());
  await t.settle();
  const li = t.doc.getElementById('groups').children[0];
  await t.click(li.querySelector('summary'));
  const one = Array.from(li.querySelectorAll('.p-end')).find((c) => c._pid === 1);
  await t.click(one.querySelector('.end-btns button'));
  await t.click(one.querySelector('button[data-ask="yes"]'));
  await t.pollOut();
  assert.deepEqual(Array.from(li.querySelectorAll('.procs > li')).map((r) => r.querySelector('.ppid').textContent), ['process 2']);
  assert.equal(li.querySelector('.project').textContent, '1 process');
  assert.equal(li.querySelector('.gcores').textContent, '0.3 cores');
  assert.equal(li.querySelector('.time').textContent, '100 MB');
});

test('a reading taken more than 10 s after End that still has the process shows it again', async () => {
  const mk = (at) => outsideView([group('app:a', [proc(1)]), group('app:b', [proc(3)])], at);
  const t = boot(reading(2000), { end: endOk(1) }, mk(1));
  await t.settle();
  const li = t.doc.getElementById('groups').children[0];
  await askEnd(t, li, '.g-end');
  const now = Date.now();
  t.state.outside = mk(now + 5000); // 5 s after: still stale
  await t.pollOut();
  assert.deepEqual(keysOf(t.doc.getElementById('groups')), ['__end-result__', 'app:b']);
  t.state.outside = mk(now + 12000); // taken later than 10 s after: it is really there
  await t.pollOut();
  assert.deepEqual(keysOf(t.doc.getElementById('groups')).sort(), ['app:a', 'app:b']);
});

test('a process number reused by another program (another start time) stays in the list', async () => {
  const t = boot(reading(2000), { end: endOk(1) }, outsideView([group('app:a', [proc(1)]), group('app:b', [proc(3)])], 1));
  await t.settle();
  const li = t.doc.getElementById('groups').children[0];
  await askEnd(t, li, '.g-end');
  t.state.outside = outsideView([group('app:z', [proc(1, { startedAt: 99999 })]), group('app:b', [proc(3)])], 1);
  await t.pollOut();
  assert.deepEqual(keysOf(t.doc.getElementById('groups')).filter((k) => k !== '__end-result__').sort(), ['app:b', 'app:z']);
});

test('an End with no answer, or an unreadable one, does not claim nothing was ended, and the list is read again', async () => {
  for (const [kind, want] of [['throw', 'The queue app did not answer, so it is not known what was ended. Look at the list in a few seconds.'], ['unreadable', 'The queue app gave an unreadable answer (status 502), so it is not known what was ended. Look at the list in a few seconds.']]) {
    const t = boot(reading(2000), { end: kind }, outsideView([group('app:a', [proc(1)])]));
    await t.settle();
    const li = t.doc.getElementById('groups').children[0];
    const before = t.state.outsideFetches;
    await askEnd(t, li, '.g-end');
    assert.equal(li.querySelector('.end-msg').textContent, want);
    assert.ok(t.state.outsideFetches > before, 'the list is read again');
  }
});

test('Slow down and Normal speed: the line goes once the row shows the new state', async () => {
  const t = boot(runReading(2000), { 'slow-run': { ok: true, message: 'Asked to slow down. It shows here in a moment.' }, 'normal-run': { ok: true, message: 'Asked to go back to normal speed. It shows here in a moment.' } });
  await t.settle();
  const run = t.doc.getElementById('running');
  await t.click(run.children[0].querySelector('.ctl-btns button[data-act="slow-run"]'));
  const row = run.children[0];
  assert.equal(row.querySelector('.ctl-msg').hidden, false);
  t.state.view = runReading(4000, runCtl({ can: { cancel: true, slow: false, normal: true }, label: 'Slowed down', slowed: true }));
  await t.poll();
  assert.equal(row.querySelector('.ctl-msg').hidden, true, 'the row shows Slowed down; the line is gone');
  await t.click(row.querySelector('.ctl-btns button[data-act="normal-run"]'));
  assert.equal(row.querySelector('.ctl-msg').hidden, false);
  t.state.view = runReading(6000);
  await t.poll();
  assert.equal(row.querySelector('.ctl-msg').hidden, true);
});

test('one general rule hides every element with the hidden attribute, over any display set by the style sheet', () => {
  const css = readFileSync(join(dirname(file), 'app.css'), 'utf8');
  assert.match(css, /^\[hidden\] \{ display: none !important; \}/m, 'author display rules (flex, grid, block) would otherwise beat hidden');
});

// ---- S2: a failed reading keeps the last known controls but sends nothing ----

test('a failed reading keeps the rows and their buttons, switches them off with the reason, and a click sends nothing', async () => {
  const t = boot(runReading(2000));
  await t.settle();
  const run = t.doc.getElementById('running');
  const row = run.children[0];
  const before = Array.from(row.querySelectorAll('.ctl-btns button')).map((b) => b.textContent);
  assert.ok(before.length > 0);
  t.state.view = { ok: false, error: 'The queue could not be read.', at: null };
  await t.poll();
  assert.equal(t.doc.body.dataset.state, 'failed');
  assert.match(t.doc.getElementById('ctl-line').textContent, /last reading failed.*switched off/i, 'the reason, not "View only."');
  assert.doesNotMatch(t.doc.getElementById('ctl-line').textContent, /View only/);
  assert.deepEqual(Array.from(row.querySelectorAll('.ctl-btns button')).map((b) => b.textContent), before, 'the last known controls stay');
  for (const b of row.querySelectorAll('.ctl-btns button')) assert.equal(b.getAttribute('aria-disabled'), 'true', `${b.textContent} looks switched off`);
  await t.click(row.querySelector('.ctl-btns button[data-act="slow-run"]'));
  assert.deepEqual(t.posts, [], 'nothing is sent while the reading is failed');
  assert.match(row.querySelector('.ctl-msg').textContent, /switched off/i);
  t.state.view = runReading(6000);
  await t.poll();
  for (const b of run.children[0].querySelectorAll('.ctl-btns button')) assert.equal(b.getAttribute('aria-disabled'), null);
  assert.match(t.doc.getElementById('ctl-line').textContent, /^Controls are on/);
  await t.click(run.children[0].querySelector('.ctl-btns button[data-act="slow-run"]'));
  assert.equal(t.posts.length, 1, 'a good reading is back: the click is sent');
});

test('Stop new jobs sends nothing while the reading is failed', async () => {
  const t = boot(cancelReading(2000));
  await t.settle();
  t.state.view = { ok: false, error: 'x', at: null };
  await t.poll();
  await t.click(t.doc.getElementById('stop-btn'));
  assert.deepEqual(t.posts, []);
});

// ---- S3: no "nothing was changed" after an answer that never came ----

for (const how of ['throw', 'unreadable']) {
  test(`an action whose answer is ${how === 'throw' ? 'missing' : 'unreadable'} does not claim nothing was changed, and the list is read again`, async () => {
    const t = boot(runReading(2000), { 'cancel-run': how });
    await t.settle();
    const row = t.doc.getElementById('running').children[0];
    await t.click(row.querySelector('.ctl-btns button[data-act="cancel-run"]'));
    const before = t.state.queueFetches;
    await t.click(btnOf(row, 'Cancel the job'));
    const said = t.doc.getElementById('running').children[0].querySelector('.fail').textContent;
    assert.match(said, /not known whether it was done/);
    assert.match(said, /Look at the list in a few seconds/);
    assert.doesNotMatch(said, /Nothing was changed|nothing was changed/);
    assert.ok(t.state.queueFetches > before, 'a new reading was asked for');
    assert.ok(t.doc.getElementById('running').children[0].querySelector('.ctl-btns button[data-act="cancel-run"]'), 'Cancel can be tried again');
  });
}

test('Stop new jobs with no answer says it is not known, not that nothing changed', async () => {
  const t = boot(cancelReading(2000), { stop: 'throw' });
  await t.settle();
  await t.click(t.doc.getElementById('stop-btn'));
  assert.equal(t.posts.length, 1);
  const text = t.doc.getElementById('strip-text').textContent;
  assert.match(text, /not known whether it was done/);
  assert.doesNotMatch(text, /nothing was changed/i);
});

// ---- S4: a held reading is filtered for ended programs once, when it is drawn ----

test('a held reading that still has an ended process is filtered when drawn, and a later cached reading does not bring it back', async () => {
  const stale = (at) => outsideView([group('app:a', [proc(1, { cores: 0.3, memMb: 100 }), proc(2, { cores: 0.3, memMb: 100 })], { cores: 0.6, memMb: 200 })], at);
  const t = boot(reading(2000), { end: endOk(1) }, stale(1));
  await t.settle();
  const list = t.doc.getElementById('groups');
  const li = list.children[0];
  await t.click(li.querySelector('summary'));
  const one = Array.from(li.querySelectorAll('.p-end')).find((c) => c._pid === 1);
  await t.click(one.querySelector('.end-btns button'));
  await t.click(one.querySelector('button[data-ask="yes"]'));
  await t.pollOut();
  const pids = () => Array.from(list.children[0].querySelectorAll('.procs > li')).map((r) => r.querySelector('.ppid').textContent);
  assert.deepEqual(pids(), ['process 2']);
  const btn = endBtn(list.children[0], '.g-end');
  for (const f of list.listeners.mouseover) f({ target: btn });
  t.state.outside = stale(2);
  await t.pollOut(); // held under the mouse
  for (const f of list.listeners.mouseout) f({ target: btn, relatedTarget: null }); // drawn now
  assert.deepEqual(pids(), ['process 2'], 'the held reading is drawn without the ended process');
  t.state.outside = stale(3);
  await t.pollOut(); // a cached reading that still has it, inside the 10 s rule
  assert.deepEqual(pids(), ['process 2'], 'the ended process does not come back early');
});

// ---- S6: the running list is held under the mouse like the waiting list ----

test('the mouse on a running job\'s buttons holds the running list still until it leaves', async () => {
  const t = boot(runReading(2000));
  await t.settle();
  const run = t.doc.getElementById('running');
  const first = run.children[0];
  const btn = first.querySelector('.ctl-btns button');
  for (const f of run.listeners.mouseover) f({ target: btn });
  const swapped = runReading(4000);
  swapped.running = swapped.running.slice().reverse();
  t.state.view = swapped;
  await t.poll();
  assert.equal(run.children[0], first, 'held while the mouse rests on the buttons');
  assert.equal(run.children[0].dataset.key, 'r1');
  for (const f of run.listeners.mouseout) f({ target: btn, relatedTarget: null });
  assert.equal(run.children[0].dataset.key, 'r2', 'drawn when the mouse leaves');
});

test('the question of a running job names the job', async () => {
  const t = boot(runReading(2000));
  await t.settle();
  const row = t.doc.getElementById('running').children[1];
  await t.click(row.querySelector('.ctl-btns button[data-act="cancel-run"]'));
  assert.match(row.querySelector('.ask-text').textContent, /^Cancel job r2\?/);
});

// ---- S7: one lost answer never ends the page for good ----

const gonePage = (t) => t.doc.body.dataset.state === 'gone';
const bannerText = (t) => t.doc.getElementById('banner').textContent;

test('one or two lost answers do not end the page; the next good reading brings it back to normal', async () => {
  const clock = { now: 100000 };
  const t = boot(reading(2000), {}, null, { clock });
  await t.settle();
  t.state.down = true;
  for (let i = 0; i < 3; i += 1) { clock.now += 2000; await t.poll(); }
  assert.equal(gonePage(t), false, 'three lost answers within a few seconds: not closed');
  t.state.down = false;
  clock.now += 2000;
  await t.poll();
  assert.equal(t.doc.body.dataset.state, 'ok');
  assert.equal(t.doc.getElementById('banner').hidden, true);
  assert.equal(t.wait.children.length, 2);
});

test('a lost answer on the hold request does not end the page while the server answers again', async () => {
  const t = boot(reading(2000), {}, null, { here: async () => { throw new Error('dropped'); } });
  await t.settle();
  assert.equal(gonePage(t), false);
  const again = t.timers.find((f) => f.name === 'holdHere');
  assert.ok(again, 'the hold is tried again later');
  t.state.here = () => new Promise(() => {});
  await t.poll();
  assert.equal(t.doc.body.dataset.state, 'ok');
});

test('"closed" only after several failures in a row over at least 15 s; the page then keeps trying slowly and comes back by itself', async () => {
  const clock = { now: 100000 };
  const t = boot(reading(2000), {}, null, { clock });
  await t.settle();
  t.state.down = true;
  for (let i = 0; i < 6; i += 1) { clock.now += 2000; await t.poll(); } // 12 s: many failures, too short
  assert.equal(gonePage(t), false);
  clock.now += 6000;
  await t.poll();
  assert.equal(gonePage(t), true, 'over 15 s of failures in a row');
  assert.match(bannerText(t), /has closed/);
  const retry = t.timers.filter((f) => f.name === 'retryGone').at(-1);
  assert.ok(retry, 'it keeps trying, slowly');
  t.state.down = false;
  retry();
  await t.settle(); await t.settle();
  assert.equal(gonePage(t), false, 'the server answers: the page is back');
  assert.equal(t.doc.getElementById('banner').hidden, true);
  assert.ok(t.timers.some((f) => f.name === 'pollQueue'), 'polling goes on');
});

test('a malformed key in the link does not stop the page from starting', async () => {
  const doc = makeDom();
  const sb = { module: { exports: {} }, document: doc, window: {}, location: { hash: '#k=%E0%A4%A', pathname: '/', search: '' }, history: { replaceState() {} }, sessionStorage: { getItem: () => '', setItem() {} },
    performance: { now: () => 0 }, fetch: async () => ({ status: 200, ok: true, json: async () => reading(2000), text: async () => '' }), Date, Map, Set, Math, Number, String, Array, Object, JSON, Promise, Boolean, console, clearTimeout() {}, setTimeout() {}, decodeURIComponent };
  runInNewContext(readFileSync(file, 'utf8'), sb, { filename: 'app.js' });
  await new Promise((r) => setImmediate(r));
  assert.equal(doc.body.dataset.state, 'ok');
});

// ---- M1 decided differently: Stop new jobs has no question; the way back shows at once ----

test('Stop new jobs asks nothing, shows the way back at once even if the answer has no view, and a double click cannot stop and start again', async () => {
  const until = new Date(2030, 0, 1, 18, 30).getTime();
  const t = boot(cancelReading(2000), { stop: () => { t.state.view = cancelReading(3000, { stop: { at: 1000, until, notCovered: 0 } }); return { ok: true, message: 'ok' }; }, unstop: () => { t.state.view = cancelReading(4000); return { ok: true, message: 'ok' }; } });
  await t.settle();
  const strip = t.doc.getElementById('strip-btn');
  assert.equal(strip.hidden, true);
  const btn = t.doc.getElementById('stop-btn');
  const first = t.click(btn);
  const second = t.click(btn); // a double click: the second press comes before the answer
  await first; await second;
  assert.equal(t.posts.length, 1, 'only one stop is sent');
  assert.equal(t.posts[0].action, 'stop');
  assert.equal(strip.hidden, false, '"Let them start again" shows at once');
  assert.equal(btn.getAttribute('aria-disabled'), 'true', 'Stop is off while stopped');
  assert.ok(Array.from(t.doc.getElementById('waiting').querySelectorAll('.ctl-ask')).every((a) => a.hidden), 'no question is open: Stop asks nothing');
  await t.click(btn);
  assert.equal(t.posts.length, 1, 'a click on the stopped Stop sends nothing');
  await t.click(strip);
  assert.deepEqual(t.posts[1], { action: 'unstop' }, 'the way back works');
});

// ---- the result of a cancel, from the queue's own record ----
async function askRun(t, id = 'r1') {
  const run = t.doc.getElementById('running');
  const row = Array.from(run.children).find((li) => li.dataset.key === id);
  await t.click(row.querySelector('.ctl-btns button[data-act="cancel-run"]'));
  await t.click(btnOf(row, 'Cancel the job'));
  return run;
}
const withoutR1 = (at, cancels = []) => { const g = runReading(at); g.running = g.running.slice(1); g.cancels = cancels; return g; };
const endMsgs = (ul) => Array.from(ul.children).filter((li) => li.dataset.key.startsWith('__result__')).map((li) => li.querySelector('.end-msg').textContent);

test('a record that says some programs could not be ended: the line names them and how many', async () => {
  const t = boot(runReading(2000), { 'cancel-run': { ok: true, message: 'Cancelling.' } });
  await t.settle();
  const run = await askRun(t);
  t.state.view = withoutR1(4000, [rec('r1', { how: 'left', left: ['node', 'java'], leftMore: 1 })]);
  await t.poll();
  assert.equal(run.children[0].querySelector('.end-msg').textContent, 'job r1 was cancelled, but 3 of its programs could not be ended and still run: node, java and 1 more.');
});

test('leftCount gives the number: four programs that share a name; one program says "still runs"', async () => {
  const t = boot(runReading(2000), { 'cancel-run': { ok: true, message: 'Cancelling.' } });
  await t.settle();
  const run = await askRun(t);
  t.state.view = withoutR1(4000, [rec('r1', { how: 'left', left: ['node.exe'], leftCount: 4 })]);
  await t.poll();
  assert.equal(run.children[0].querySelector('.end-msg').textContent, 'job r1 was cancelled, but 4 of its programs could not be ended and still run: node.exe.');
});

test('leftCount 1: the sentence says "still runs"', async () => {
  const t = boot(runReading(2000), { 'cancel-run': { ok: true, message: 'Cancelling.' } });
  await t.settle();
  const run = await askRun(t);
  t.state.view = withoutR1(4000, [rec('r1', { how: 'left', left: ['node.exe'], leftCount: 1 })]);
  await t.poll();
  assert.equal(run.children[0].querySelector('.end-msg').textContent, 'job r1 was cancelled, but 1 of its programs could not be ended and still runs: node.exe.');
});

test('spared programs with the same name are named once', async () => {
  const t = boot(runReading(2000), { 'cancel-run': { ok: true, message: 'Cancelling.' } });
  await t.settle();
  const run = await askRun(t);
  t.state.view = withoutR1(4000, [rec('r1', { spared: ['postgres.exe', 'postgres.exe'] })]);
  await t.poll();
  assert.equal(run.children[0].querySelector('.end-msg').textContent, 'job r1 was cancelled. postgres.exe keeps running; other jobs may use it.');
});

test('several spared programs use the plural sentence; names past five say how many more', async () => {
  const t = boot(runReading(2000), { 'cancel-run': { ok: true, message: 'Cancelling.' } });
  await t.settle();
  const run = await askRun(t);
  t.state.view = withoutR1(4000, [rec('r1', { spared: ['Gradle', 'Docker'] })]);
  await t.poll();
  assert.equal(run.children[0].querySelector('.end-msg').textContent, 'job r1 was cancelled. Gradle and Docker keep running; other jobs may use them.');
});

test('a record for another start of the same id, or another kind, is not this cancel', async () => {
  const t = boot(runReading(2000), { 'cancel-run': { ok: true, message: 'Cancelling.' } });
  await t.settle();
  const run = await askRun(t);
  t.state.view = withoutR1(4000, [rec('r1', { startedAt: 999 }), rec('r1', { kind: 'wait', startedAt: null, queuedAt: 1000 })]);
  await t.poll();
  assert.match(run.children[0].querySelector('.end-msg').textContent, /^job r1 is gone\. The queue has no record/);
});

test('the record one reading later changes the line; the 20 seconds do not start again', async () => {
  const t = boot(runReading(2000), { 'cancel-run': { ok: true, message: 'Cancelling.' } });
  await t.settle();
  const run = await askRun(t);
  t.state.view = withoutR1(4000);
  await t.poll();
  assert.match(run.children[0].querySelector('.end-msg').textContent, /is gone/);
  const timers = t.timers.filter((f) => f.name === 'clearResult').length;
  t.state.view = withoutR1(6000, [rec('r1')]);
  await t.poll();
  assert.equal(run.children[0].querySelector('.end-msg').textContent, 'job r1 was cancelled. Everything it started has ended.');
  assert.equal(t.timers.filter((f) => f.name === 'clearResult').length, timers, 'no new timer');
});

test('two cancelled jobs keep a line each, and one clearing leaves the other', async () => {
  const t = boot(runReading(2000), { 'cancel-run': { ok: true, message: 'Cancelling.' } });
  await t.settle();
  await askRun(t, 'r1');
  await askRun(t, 'r2');
  const g = runReading(4000);
  g.running = [];
  g.cancels = [rec('r1'), rec('r2', { startedAt: 1500, how: 'left', left: ['node'] })];
  t.state.view = g;
  await t.poll();
  const run = t.doc.getElementById('running');
  assert.deepEqual(endMsgs(run), ['job r1 was cancelled. Everything it started has ended.', 'job r2 was cancelled, but 1 of its programs could not be ended and still runs: node.']);
  t.timers.filter((f) => f.name === 'clearResult')[0]();
  assert.deepEqual(endMsgs(run), ['job r2 was cancelled, but 1 of its programs could not be ended and still runs: node.']);
});

test('a reading that fails between the ask and the end changes nothing; the line still comes', async () => {
  const t = boot(runReading(2000), { 'cancel-run': { ok: true, message: 'Cancelling.' } });
  await t.settle();
  const run = await askRun(t);
  t.state.view = { ok: false, error: 'x', at: null };
  await t.poll();
  assert.match(run.children[0].querySelector('.ctl-msg').textContent, /^Asked to cancel\./);
  t.state.view = withoutR1(6000, [rec('r1')]);
  await t.poll();
  assert.equal(run.children[0].querySelector('.end-msg').textContent, 'job r1 was cancelled. Everything it started has ended.');
});

test('a cancelled waiting job: its command was not run; or no record; the line sits in the waiting list and is no job', async () => {
  const t = boot(cancelReading(2000), { cancel: { ok: true, message: 'Cancelling.' } });
  await t.settle();
  const row = t.wait.children[0];
  await t.click(row.querySelector('.ctl-btns button[data-act="cancel"]'));
  await t.click(btnOf(row, 'Cancel the job'));
  const gone = cancelReading(4000);
  gone.waiting = gone.waiting.slice(1);
  gone.cancels = [rec('w1', { kind: 'wait', startedAt: null, queuedAt: 1000 })];
  t.state.view = gone;
  await t.poll();
  const line = t.wait.children[0];
  assert.equal(line.querySelector('.end-msg').textContent, 'job w1 was cancelled. Its command was not run.');
  assert.equal(t.wait.children.length, 2, 'the result line and the other waiting job');
  assert.equal(t.doc.getElementById('waiting-count').textContent, '1', 'the count skips the line');
  assert.equal(line.querySelector('.ctl-btns'), null, 'no buttons, not draggable');
  assert.equal(line._job, undefined);
  t.timers.filter((f) => f.name === 'clearResult').at(-1)();
  assert.equal(t.wait.children.length, 1);
});

test('a waiting job gone with no record says so', async () => {
  const t = boot(cancelReading(2000), { cancel: { ok: true, message: 'Cancelling.' } });
  await t.settle();
  const row = t.wait.children[0];
  await t.click(row.querySelector('.ctl-btns button[data-act="cancel"]'));
  await t.click(btnOf(row, 'Cancel the job'));
  const gone = cancelReading(4000);
  gone.waiting = gone.waiting.slice(1);
  t.state.view = gone;
  await t.poll();
  assert.equal(t.wait.children[0].querySelector('.end-msg').textContent, 'job w1 is gone. The queue has no record of a cancel, so it finished on its own or its session ended.');
});

test('the answer to the cancel itself can already carry the record: the line shows at once', async () => {
  const done = withoutR1(3000, [rec('r1')]);
  const t = boot(runReading(2000), { 'cancel-run': { ok: true, message: 'Cancelling.', view: done } });
  await t.settle();
  const run = await askRun(t);
  assert.equal(run.children[0].querySelector('.end-msg').textContent, 'job r1 was cancelled. Everything it started has ended.');
});

test('a result line is not moved over: move up on the first job leaves it below the line', async () => {
  const t = boot(cancelReading(2000), { cancel: { ok: true, message: 'Cancelling.' }, 'move-up': { ok: true, message: 'Moved.' } });
  await t.settle();
  const row = t.wait.children[0];
  await t.click(row.querySelector('.ctl-btns button[data-act="cancel"]'));
  await t.click(btnOf(row, 'Cancel the job'));
  const gone = cancelReading(4000);
  gone.waiting = gone.waiting.slice(1);
  gone.waiting[0].actions = { 'move-up': act('Move up') };
  t.state.view = gone;
  await t.poll();
  assert.equal(t.wait.children[0].dataset.key.startsWith('__result__'), true);
  const w2 = t.wait.children[1];
  await t.click(w2.querySelector('.ctl-btns button[data-act="move-up"]'));
  assert.equal(t.wait.children[0].dataset.key.startsWith('__result__'), true, 'the line stays where the job was');
  assert.equal(t.wait.children[1], w2);
});

// ---- review fixes: End wording, result line, tab title, badge ----

test('the End question says that programs the ended one started may end with it', async () => {
  const t = boot(reading(2000), {}, outsideView([group('app:waiter', [proc(1), proc(2)]), group('app:solo', [proc(3)])]));
  await t.settle();
  const list = t.doc.getElementById('groups');
  const many = Array.from(list.children).find((x) => x.dataset.key === 'app:waiter');
  await t.click(endBtn(many, '.g-end'));
  assert.match(many.querySelector('.g-end .ask-text').textContent, /It stops at once; anything not saved in it is lost\. Programs they started may end with them\.$/);
  const one = Array.from(many.querySelectorAll('.p-end')).find((c) => c._pid === 2);
  await t.click(btnOf(many.querySelector('.g-end'), 'Keep it'));
  await t.click(one.querySelector('.end-btns button'));
  assert.match(one.querySelector('.ask-text').textContent, /lost\. Programs it started may end with it\.$/);
});

test('an End that ended nothing says "Nothing was ended" in the warning look, not "Done"', async () => {
  const none = { ok: true, ended: 0, gone: 0, leftAlone: [{ pid: 1, name: 'zz-waiter.exe' }], failed: [], freed: { cores: 0, memMb: 0 }, message: 'Nothing was ended. 1 was left alone: zz-waiter.exe.' };
  const t = boot(reading(2000), { end: none }, outsideView([group('app:a', [proc(1)], { cores: 3 }), group('app:b', [proc(2)], { cores: 2 })]));
  await t.settle();
  const li = t.doc.getElementById('groups').children[0];
  await t.click(endBtn(li, '.g-end'));
  await t.click(li.querySelector('.g-end button[data-ask="yes"]'));
  const msg = li.querySelector('.end-msg');
  assert.equal(msg.textContent, 'Nothing was ended. 1 was left alone: zz-waiter.exe.');
  assert.equal(msg.dataset.none, '1');
});

test('an End that ended something keeps the "Done" look', async () => {
  const ans = { ok: true, ended: 1, gone: 0, leftAlone: [], failed: [], freed: { cores: 0, memMb: 0 }, message: 'Ended 1 process.' };
  const t = boot(reading(2000), { end: ans }, outsideView([group('app:a', [proc(1)], { cores: 3 }), group('app:b', [proc(2)], { cores: 2 })]));
  await t.settle();
  const li = t.doc.getElementById('groups').children[0];
  await t.click(endBtn(li, '.g-end'));
  await t.click(li.querySelector('.g-end button[data-ask="yes"]'));
  assert.equal(li.querySelector('.end-msg').dataset.none, '0');
});

test('the page style gives a "nothing ended" result its own look without the green "Done: "', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../scripts/lib/queue-app/page/app.css', import.meta.url), 'utf8');
  assert.match(css, /\.end-msg\[data-none="1"\]::before \{ content: none; \}/);
  assert.match(css, /\.end-msg\[data-none="1"\] \{ border-left-color: var\(--warn\)/);
  assert.match(css, /\.banner \{ position: sticky; top: 0; z-index: \d+;/);
});

test('the tab title says "closed" or "no current reading", and the normal title comes back with a good reading', async () => {
  const clock = { now: 100000 };
  const t = boot(reading(2000), {}, null, { clock });
  await t.settle();
  assert.match(t.doc.title, /^Resource queue: \d+ running, \d+ waiting$/);
  t.state.down = true;
  clock.now += 2000; await t.poll();
  assert.equal(t.doc.title, 'Resource queue: no current reading');
  t.state.down = false;
  clock.now += 2000; await t.poll();
  assert.match(t.doc.title, /^Resource queue: \d+ running, \d+ waiting$/);
  t.state.down = true;
  for (let i = 0; i < 6; i += 1) { clock.now += 2000; await t.poll(); }
  clock.now += 6000; await t.poll();
  assert.equal(gonePage(t), true);
  assert.equal(t.doc.title, 'Resource queue: closed');
});

test('the badge on a program whose starter has ended says it is left over', async () => {
  const t = boot(reading(2000), {}, outsideView([group('app:a', [proc(1, { starterGone: true })])]));
  await t.settle();
  const li = t.doc.getElementById('groups').children[0];
  assert.equal(li.querySelector('.pgone').textContent, 'Left over: the program that started it has ended');
});
