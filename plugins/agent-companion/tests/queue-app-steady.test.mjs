// The queue page's two steadiness decisions (page/app.js, the `Steady` block at the top): when the "machine is full" line
// shows, and when a new reading waits instead of being drawn. The file is loaded without a browser: with no `document`
// it only exports the pure parts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  assert.equal(readingWaits({ ...idle, drag: true, since: 0 }), true);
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

test('the longest wait can be given', () => {
  assert.equal(readingWaits({ ...idle, focus: true, since: 98000 }, 1000), false);
  assert.equal(readingWaits({ ...idle, focus: true, since: 99500 }, 1000), true);
});

// ---- the whole page, drawn against a small stand-in for the browser's document ----

function makeDom() {
  const rx = (sel) => sel.trim().split(/\s+/).map((part) => {
    const m = /^([a-z0-9]*)((?:\.[\w-]+)*)((?:\[[\w-]+="[^"]*"\])*)$/i.exec(part.replace(/^#/, ''));
    return { id: part.startsWith('#') ? part.slice(1) : null, tag: part.startsWith('#') ? '' : m[1], cls: (m[2] || '').split('.').filter(Boolean), attrs: [...(m[3] || '').matchAll(/\[([\w-]+)="([^"]*)"\]/g)] };
  });
  const hit = (n, q) => n.nodeType === 1 && (!q.tag || n.tagName === q.tag.toUpperCase()) && (!q.id || n.id === q.id) && q.cls.every((c) => n.className.split(/\s+/).includes(c))
    && q.attrs.every(([, k, v]) => (k.startsWith('data-') ? n.dataset[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] : n.getAttribute(k)) === v);
  const chain = (n, qs) => hit(n, qs[qs.length - 1]) && (qs.length === 1 || up(n.parentNode, qs.slice(0, -1)));
  const up = (n, qs) => { for (let a = n; a && a.nodeType === 1; a = a.parentNode) if (chain(a, qs)) return true; return false; };
  class Node {
    constructor(tag) { this.nodeType = tag === '#text' ? 3 : 1; this.tagName = tag.toUpperCase(); this.childNodes = []; this.parentNode = null; this.dataset = {}; this.style = {}; this.attrs = {}; this.className = ''; this.id = ''; this.hidden = false; this._t = ''; this.listeners = {}; }
    get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
    get firstChild() { return this.childNodes[0] || null; }
    get firstElementChild() { return this.children[0] || null; }
    get previousElementSibling() { const c = this.parentNode ? this.parentNode.children : []; return c[c.indexOf(this) - 1] || null; }
    get nextElementSibling() { const c = this.parentNode ? this.parentNode.children : []; return c[c.indexOf(this) + 1] || null; }
    get classList() { return { contains: (c) => this.className.split(/\s+/).includes(c), add: (c) => { this.className = `${this.className} ${c}`.trim(); }, remove: (c) => { this.className = this.className.split(/\s+/).filter((x) => x !== c).join(' '); } }; }
    get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n === doc.documentElement; }
    get textContent() { return this.nodeType === 3 ? this._t : this.childNodes.map((c) => c.textContent).join(''); }
    set textContent(v) { this.replaceChildren(...(v === '' ? [] : [doc.createTextNode(String(v))])); }
    appendChild(c) { return this.insertBefore(c, null); }
    append(...cs) { for (const c of cs) this.appendChild(typeof c === 'string' ? doc.createTextNode(c) : c); }
    insertBefore(c, ref) { if (c.parentNode) c.remove(); c.parentNode = this; const i = ref ? this.childNodes.indexOf(ref) : -1; if (i < 0) this.childNodes.push(c); else this.childNodes.splice(i, 0, c); return c; }
    replaceChildren(...cs) { for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; this.append(...cs); }
    remove() { if (this.parentNode) this.parentNode.childNodes.splice(this.parentNode.childNodes.indexOf(this), 1); this.parentNode = null; }
    after(c) { this.parentNode.insertBefore(c, this.nextSibling()); }
    nextSibling() { const c = this.parentNode.childNodes; return c[c.indexOf(this) + 1] || null; }
    contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
    closest(sel) { const qs = rx(sel.split(',')[0]); for (let n = this; n && n.nodeType === 1; n = n.parentNode) if (chain(n, qs)) return n; return null; }
    querySelectorAll(sel) { const qs = rx(sel); const out = []; const walk = (n) => { for (const c of n.childNodes) { if (c.nodeType === 1) { if (chain(c, qs)) out.push(c); walk(c); } } }; walk(this); return out; }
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
  const labels = first.querySelectorAll('.ctl-btns button').map((b) => b.textContent);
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

function boot(first, answers = {}) {
  const doc = makeDom();
  const timers = [];
  const posts = [];
  const state = { view: first };
  const fetch = async (path, opts) => {
    if (path === '/api/here') return new Promise(() => {});
    if (path === '/api/action') {
      const body = JSON.parse(opts.body);
      posts.push(body);
      const out = typeof answers[body.action] === 'function' ? answers[body.action](body) : (answers[body.action] || { ok: true, message: 'Done.' });
      return { status: out.ok ? 200 : 409, ok: Boolean(out.ok), json: async () => out, text: async () => '' };
    }
    const body = path === '/api/queue' ? state.view : { ok: false, error: 'not tested' };
    return { status: 200, ok: true, json: async () => body, text: async () => '' };
  };
  const sb = { module: { exports: {} }, document: doc, window: {}, location: { hash: '', pathname: '/', search: '' }, history: { replaceState() {} }, sessionStorage: { getItem: () => '', setItem() {} },
    performance: { now: () => 0 }, fetch, Date, Map, Set, Math, Number, String, Array, Object, JSON, Promise, Boolean, console, clearTimeout() {}, setTimeout: (f) => timers.push(f) };
  runInNewContext(readFileSync(file, 'utf8'), sb, { filename: 'app.js' });
  const settle = () => new Promise((r) => setImmediate(r));
  const poll = async () => { timers.filter((f) => f.name === 'pollQueue').at(-1)(); await settle(); await settle(); };
  const click = async (n) => { for (const f of n.listeners.click || []) f(); await settle(); await settle(); };
  return { doc, state, posts, settle, poll, click, wait: doc.getElementById('waiting') };
}

const cancelReading = (at, extra = {}) => {
  const r = reading(at);
  r.waiting[0].actions.cancel = act('Cancel');
  return { ...r, ...extra };
};
const btnOf = (li, text) => li.querySelectorAll('button').find((b) => b.textContent === text);

test('Cancel is the last button; it opens the question in the row with focus on "Keep it"', async () => {
  const t = boot(cancelReading(2000));
  await t.settle();
  const row = t.wait.children[0];
  const labels = row.querySelectorAll('.ctl-btns button').map((b) => b.textContent);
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

test('"Cancel the job" sends the cancel and the row says "Cancelling" until a reading has no job', async () => {
  const t = boot(cancelReading(2000), { cancel: { ok: true, message: 'Cancelling.' } });
  await t.settle();
  const row = t.wait.children[0];
  await t.click(row.querySelector('.ctl-btns button[data-act="cancel"]'));
  await t.click(btnOf(row, 'Cancel the job'));
  assert.equal(t.posts.length, 1);
  assert.equal(t.posts[0].action, 'cancel');
  assert.equal(t.posts[0].id, 'w1');
  assert.equal(row.querySelector('.ctl-ask').hidden, true);
  assert.equal(row.querySelector('.mark').textContent, 'Cancelling');
  assert.equal(row.querySelector('.ctl-btns button[data-act="cancel"]'), null, 'no second cancel while it cancels');
  await t.poll();
  assert.equal(t.wait.children[0].querySelector('.mark').textContent, 'Cancelling');
  const gone = cancelReading(6000);
  gone.waiting = gone.waiting.slice(1);
  t.state.view = gone;
  await t.poll();
  assert.equal(t.wait.children.length, 1, 'the row goes with the reading that no longer has the job');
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
  assert.match(t.doc.getElementById('strip-text').textContent, /Running jobs carry on\. 2 jobs from an older version may still start\.$/);
  t.state.view = cancelReading(6000, { stop: { at: 1000, until, notCovered: 1 } });
  await t.poll();
  assert.match(t.doc.getElementById('strip-text').textContent, /1 job from an older version may still start\.$/);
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
