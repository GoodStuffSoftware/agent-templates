'use strict';
// Resource queue page. Read only. Text goes in with textContent only; widths are set through element.style
// (the page's Content-Security-Policy allows no inline script or style). Timers: the queue every 2 s, and the
// outside part every 5 s while its section is open, both only while the window is visible.

// The two small decisions that keep the page still. They touch nothing in the page, so a test can load this file without a browser
// (see the end of the file) and call them.
const Steady = (() => {
  const FULL_SHOW_AFTER = 3; // readings in a row that say "full" before the line shows
  const FULL_HIDE_AFTER = 3; // readings in a row that say "not full" before it goes
  const HOLD_MAX_MS = 10000; // the keyboard on a button holds the list for at most this long; a mouse over one, until it has rested this long
  const DRAG_MAX_MS = 60000; // the longest a drag holds the reading, the first one that waited counted

  /** One reading in, the new state out: { shown, run }. `run` counts the readings in a row that disagree with `shown`. */
  function stepFull(state, isFull, opts = {}) {
    const showAfter = opts.showAfter || FULL_SHOW_AFTER;
    const hideAfter = opts.hideAfter || FULL_HIDE_AFTER;
    let shown = Boolean(state && state.shown);
    let run = state && Number.isFinite(state.run) ? state.run : 0;
    if (Boolean(isFull) === shown) run = 0;
    else { run += 1; if (run >= (shown ? hideAfter : showAfter)) { shown = !shown; run = 0; } }
    return { shown, run };
  }

  /**
   * Does a new reading wait instead of being drawn? { drag, pressed } always wait (a press has its own short timer, a drag ends
   * with the drop). A mouse over an opened waiting job's buttons (`hover`) holds until it has rested there, without moving, for
   * maxMs (`lastMove`). The keyboard on one (`focus`) holds for at most maxMs after the first reading that had to wait (`since`,
   * null when none has); then one is drawn and the count starts again.
   */
  function readingWaits(s, maxMs = HOLD_MAX_MS) {
    if (s.pressed) return true;
    if (s.drag) return s.since === null || s.since === undefined || s.now - s.since < DRAG_MAX_MS; // a dragend that never comes must not freeze the list
    const keyHolds = s.focus && (s.since === null || s.since === undefined || s.now - s.since < maxMs);
    const mouseHolds = s.hover && (s.lastMove === null || s.lastMove === undefined || s.now - s.lastMove < maxMs);
    return Boolean(keyHolds || mouseHolds);
  }
  return { stepFull, readingWaits, FULL_SHOW_AFTER, FULL_HIDE_AFTER, HOLD_MAX_MS, DRAG_MAX_MS };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = Steady;

if (typeof document !== 'undefined') (() => {
  const QUEUE_MS = 2000;
  const OUTSIDE_MS = 5000;
  const PALETTE = 8;
  const MAX_PROCS = 40;
  const ROOM_TEXT = 'There is room: waiting jobs start when their slots are free.';
  const GONE_AFTER_FAILS = 4; // failures in a row ...
  const GONE_AFTER_MS = 15000; // ... that began at least this long ago
  const GONE_RETRY_MS = 15000; // after "closed" the page still looks, this slowly
  const HOLD_RETRY_MS = 5000;
  const START_COMMAND = 'node ~/.claude/agent-companion/bin/resource-queue.mjs app';
  const KIND_NAMES = { app: 'App', agents: 'Agents', claude: 'Claude', antivirus: 'Antivirus', system: 'System', queue: 'Queue jobs' };

  const $ = (id) => document.getElementById(id);
  const ui = {
    live: $('live'), updated: $('updated'), banner: $('banner'),
    boxText: $('box-text'), strip: $('strip'), boxBar: $('box-bar'), cpuText: $('cpu-text'), cpuBar: $('cpu-bar'), cpuNote: $('cpu-note'),
    named: $('named'), namedEmpty: $('named-empty'),
    running: $('running'), runningEmpty: $('running-empty'), runningCount: $('running-count'),
    waiting: $('waiting'), waitingEmpty: $('waiting-empty'), waitingCount: $('waiting-count'),
    stripText: $('strip-text'), stripBtn: $('strip-btn'), stopCtl: $('stop-ctl'), stopFor: $('stop-for'), stopBtn: $('stop-btn'),
    ctlLine: $('ctl-line'), runningHead: $('running-h'), waitingHead: $('waiting-h'), outside: $('outside'), outsideLine: $('outside-line'), outsideError: $('outside-error'), endWhy: $('end-why'), groups: $('groups'), outsideCount: $('outside-count'),
  };

  const app = { key: '', gone: false, readFailed: false, netFails: 0, failSince: null, holding: false, goneTimer: 0, lastGood: null, lastGoodAt: null, haveOutside: false, queueTimer: 0, outsideTimer: 0, queueBusy: false, outsideBusy: false,
    controls: { enabled: false, why: '' }, msgs: new Map(), drag: null, deferred: null, deferredSince: null, pressed: false, hover: false, lastMove: null, pressTimer: 0, full: { shown: false, run: 0 },
    ask: null, cancelling: new Map(), stopBusy: false, stopMsg: null, results: new Map(),
    endAsk: null, endBusy: false, endMsg: null, endNotes: null, endTimer: 0, outDeferred: null, outSince: null, outHover: false, outMove: null, outFresh: false, outAgain: false, lastOut: null, ended: new Map(), listHover: false, outOrder: null };

  // ---------- small helpers ----------

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function setText(n, t) { if (n.textContent !== t) n.textContent = t; }
  function setClass(n, c) { if (n.className !== c) n.className = c; }
  function setTitle(n, t) { if (n.title !== t) n.title = t; }
  function setHidden(n, h) { if (n.hidden !== h) n.hidden = h; }
  function num(x) { return typeof x === 'number' && Number.isFinite(x) ? x : null; }
  function round1(x) { return Math.round(x * 10) / 10; }
  function plural(n, one, many) { return `${n} ${n === 1 ? one : many}`; }

  function fmtDur(ms) {
    const v = num(ms);
    if (v === null) return '';
    const s = Math.max(0, Math.round(v / 1000));
    if (s < 60) return `${s} s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m} min`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h} h ${String(m % 60).padStart(2, '0')} min`;
    return `${Math.floor(h / 24)} d ${h % 24} h`;
  }
  // A span of whole minutes, said one way everywhere ("52 min", "1 h", "1 h 30 min"). Matches the app's own wording in view.mjs.
  function fmtSpan(ms) {
    const m = Math.max(1, Math.round(ms / 60000));
    if (m < 60) return `${m} min`;
    return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`;
  }
  function fmtMem(mb) {
    const v = num(mb);
    if (v === null) return '';
    return v >= 1024 ? `${round1(v / 1024)} GB` : `${Math.round(v)} MB`;
  }
  function fmtCores(c) { const v = num(c); return v === null ? '' : v < 0.05 ? 'idle' : `${round1(v)} ${round1(v) === 1 ? 'core' : 'cores'}`; }
  function fmtHM(ms) {
    const v = num(ms);
    return v === null ? '' : new Date(v).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  function fmtClock(ms, withDate) {
    const v = num(ms);
    if (v === null) return '';
    const d = new Date(v);
    const t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    return withDate && d.toDateString() !== new Date().toDateString() ? `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${t}` : t;
  }
  function pct(part, whole) { return whole > 0 ? Math.max(0, Math.min(100, (part / whole) * 100)) : 0; }

  // Keep the rows of a list in step with the data without rebuilding them: rows keep their place, their
  // open state and focus. A row moves only when its position changed, and focus is put back after a move.
  function syncList(ul, items, keyOf, make, update, fallback) {
    const existing = new Map();
    const before = Array.from(ul.children);
    for (const li of before) existing.set(li.dataset.key, li);
    const active = document.activeElement;
    const heldBy = active && active !== document.body ? before.find((li) => li.contains(active)) : null;
    const wanted = [];
    for (const item of items) {
      const k = String(keyOf(item));
      let li = existing.get(k);
      if (li) existing.delete(k);
      else { li = make(item); li.dataset.key = k; }
      update(li, item);
      wanted.push(li);
    }
    for (const li of existing.values()) li.remove();
    wanted.forEach((li, i) => {
      const at = ul.children[i];
      if (at !== li) ul.insertBefore(li, at || null);
    });
    // The row that held the keyboard is gone: the focus goes to the next row's heading, else the one before, else the list's own heading.
    if (heldBy && !heldBy.isConnected) {
      const at = before.indexOf(heldBy);
      const alive = (li) => li.parentNode === ul && Boolean(li.querySelector('summary')); // a result line has no heading to take the focus
      const near = before.slice(at + 1).find(alive) || before.slice(0, at).reverse().find(alive);
      const target = near ? near.querySelector('summary') : fallback;
      if (target) { target.focus({ preventScroll: true }); return; }
    }
    if (active && active !== document.body && active.isConnected && document.activeElement !== active && !(active.closest && active.closest(".ctl-ask") && active.closest(".ctl-ask").hidden)) active.focus({ preventScroll: true });
  }

  // ---------- connection ----------

  function readKey() {
    let key = '';
    const m = /(?:^#|&)k=([^&]+)/.exec(location.hash);
    if (m) { try { key = decodeURIComponent(m[1]); } catch (e) { key = ''; } } // a malformed link: no key, and the page still starts
    try {
      if (key) sessionStorage.setItem('queue-key', key);
      else key = sessionStorage.getItem('queue-key') || '';
    } catch (e) { /* storage blocked: the key lives only in memory */ }
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
    return key;
  }

  async function api(path) {
    return fetch(path, { headers: { 'x-queue-key': app.key }, cache: 'no-store', credentials: 'omit', redirect: 'error' });
  }

  async function post(path, body) {
    return fetch(path, {
      method: 'POST', headers: { 'x-queue-key': app.key, 'content-type': 'application/json' }, body: JSON.stringify(body),
      cache: 'no-store', credentials: 'omit', redirect: 'error',
    });
  }

  const TITLE_NO_READING = 'Resource queue: no current reading';
  function setState(s) { if (document.body.dataset.state !== s) document.body.dataset.state = s; }

  function showBanner(kind, lines, code) {
    ui.banner.dataset.kind = kind;
    ui.banner.replaceChildren();
    for (const l of lines) ui.banner.appendChild(el('p', '', l));
    if (code) { const p = el('p', ''); p.appendChild(el('code', '', code)); ui.banner.appendChild(p); }
    setHidden(ui.banner, false);
  }
  function hideBanner() { setHidden(ui.banner, true); }

  function markGone() {
    if (app.gone) return;
    app.gone = true;
    clearTimeout(app.queueTimer);
    clearTimeout(app.outsideTimer);
    setState('gone');
    document.title = 'Resource queue: closed';
    setText(ui.updated, app.lastGoodAt ? `Closed. Last reading at ${fmtClock(app.lastGoodAt)}.` : 'Closed.');
    showBanner('gone', ['The queue app has closed. Start it again with:'], START_COMMAND);
    clearTimeout(app.goneTimer);
    app.goneTimer = setTimeout(retryGone, GONE_RETRY_MS); // it is not final: if the app answers again, the page comes back
  }

  async function retryGone() {
    if (!app.gone || app.keyBad) return;
    let res = null;
    try { res = await api('/api/queue'); } catch (e) { res = null; }
    if (res && (res.status === 401 || res.status === 403)) return keyRejected();
    if (!res) { clearTimeout(app.goneTimer); app.goneTimer = setTimeout(retryGone, GONE_RETRY_MS); return; }
    app.gone = false; // the app answers: back to normal
    app.netFails = 0;
    app.failSince = null;
    hideBanner();
    pollQueue();
    if (ui.outside.open) pollOutside();
    holdHere();
  }

  function keyRejected() {
    app.gone = true;
    app.keyBad = true;
    clearTimeout(app.queueTimer);
    clearTimeout(app.outsideTimer);
    setState('gone');
    document.title = TITLE_NO_READING;
    setText(ui.updated, 'Not connected.');
    showBanner('gone', ['This window was not accepted by the queue app. Close it and open the page again from the link the app prints.', 'To start the app again:'], START_COMMAND);
  }

  // The app keeps one request open while this window is there. When it ends, the app has closed.
  async function holdHere() {
    if (app.holding || app.gone) return;
    app.holding = true;
    try { await holdLoop(); } finally { app.holding = false; }
  }
  async function holdLoop() {
    let quick = 0;
    while (!app.gone) {
      const t0 = performance.now();
      try {
        const res = await api('/api/here');
        if (res.status === 401 || res.status === 403) return;
        if (!res.ok) return;
        await res.text();
      } catch (e) {
        netFailed(); // one dropped connection is not the end; it is counted with the failed readings
        if (!app.gone) setTimeout(holdHere, HOLD_RETRY_MS);
        return;
      }
      app.netFails = 0;
      app.failSince = null;
      quick = performance.now() - t0 < 1000 ? quick + 1 : 0;
      if (quick >= 3) return;
    }
  }

  // ---------- queue polling ----------

  function visible() { return document.visibilityState === 'visible'; }

  function scheduleQueue() {
    clearTimeout(app.queueTimer);
    if (app.gone || !visible()) return;
    app.queueTimer = setTimeout(pollQueue, QUEUE_MS);
  }
  function scheduleOutside() {
    clearTimeout(app.outsideTimer);
    if (app.gone || !visible() || !ui.outside.open) return;
    app.outsideTimer = setTimeout(pollOutside, OUTSIDE_MS);
  }

  async function pollQueue() {
    if (app.gone || app.queueBusy) return;
    app.queueBusy = true;
    clearTimeout(app.queueTimer);
    try {
      let res;
      try { res = await api('/api/queue'); } catch (e) { app.readFailed = true; switchButtons(true); setText(ui.ctlLine, READ_OFF); return netFailed(); }
      app.netFails = 0;
      app.failSince = null;
      if (res.status === 401 || res.status === 403) return keyRejected();
      let view = null;
      try { view = await res.json(); } catch (e) { view = null; }
      if (!view || typeof view !== 'object') view = { ok: false, error: `The queue app answered with an unreadable reply (status ${res.status}).`, at: null };
      else if (!res.ok && view.ok !== false) view = { ok: false, error: `The queue app answered with status ${res.status}.`, at: view.at ?? null };
      const wasFailed = app.readFailed;
      app.readFailed = view.ok === false; // set before the hold gate: a click is judged by the newest reading, drawn or not
      if (wasFailed && !app.readFailed) switchButtons(false);
      renderQueue(view);
    } finally {
      app.queueBusy = false;
      scheduleQueue();
    }
  }

  async function pollOutside() {
    if (app.gone || !ui.outside.open) return;
    if (app.outsideBusy) { if (app.outFresh) app.outAgain = true; return; }
    app.outsideBusy = true;
    clearTimeout(app.outsideTimer);
    const fresh = app.outFresh; // asked for by an End: this reading is drawn even with the mouse still on the row
    app.outFresh = false;
    try {
      let res;
      try { res = await api('/api/outside'); } catch (e) { return netFailed(); }
      app.netFails = 0;
      app.failSince = null;
      if (res.status === 401 || res.status === 403) return keyRejected();
      let view = null;
      try { view = await res.json(); } catch (e) { view = null; }
      if (!view || typeof view !== 'object') view = { ok: false, error: `The queue app answered with an unreadable reply (status ${res.status}).` };
      renderOutside(view, fresh);
    } finally {
      app.outsideBusy = false;
      if (app.outAgain) { app.outAgain = false; pollOutside(); } else scheduleOutside();
    }
  }

  // The app counts as closed only after several failures in a row over a while, never after one or two.
  function netFailed() {
    app.netFails += 1;
    if (app.failSince === null) app.failSince = Date.now();
    if (app.netFails >= GONE_AFTER_FAILS && Date.now() - app.failSince >= GONE_AFTER_MS) markGone();
    else {
      setText(ui.updated, 'Could not reach the queue app. Trying again...');
      document.title = TITLE_NO_READING;
    }
  }

  // ---------- rendering: queue ----------

  const colorOf = new Map();
  function colorFor(id) {
    if (!colorOf.has(id)) {
      const used = new Set(colorOf.values());
      let i = 0;
      while (used.has(i) && i < PALETTE) i += 1;
      colorOf.set(id, i % PALETTE);
    }
    return colorOf.get(id);
  }

  // The box count; where there is none, "no slots" only when no named slot is held or wanted either (the name is shown instead).
  function slotsText(job) {
    const box = num(job.resources && job.resources.box);
    if (box !== null) return plural(box, 'slot', 'slots');
    return namedOf(job).length ? '' : 'no slots';
  }
  function namedOf(job) {
    return Object.keys(job.resources || {}).filter((k) => k !== 'box');
  }

  // The question before something is done sits in the row, in place of the buttons: no browser dialog. One make for the cancel question and the
  // End question: text, the button that does it, "Keep it" (the safe answer; the opener puts focus on it), and Escape keeps it too.
  function makeAsk(yesText, onYes, onKeep, keepText) {
    const ask = el('div', 'ctl-ask');
    ask.hidden = true;
    ask.setAttribute('role', 'group');
    const askBtns = el('div', 'ask-btns');
    const yes = el('button', 'btn btn-danger', yesText);
    yes.type = 'button';
    yes.dataset.ask = 'yes';
    yes.addEventListener('click', onYes);
    const no = el('button', 'btn', keepText || 'Keep it');
    no.type = 'button';
    no.dataset.ask = 'no';
    no.addEventListener('click', onKeep);
    askBtns.append(yes, no);
    ask.append(el('p', 'ask-text'), askBtns);
    ask.addEventListener('keydown', (e) => { if (e.key === 'Escape') { if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); onKeep(); } });
    return ask;
  }
  // The buttons or the question, never both; the question's words are set only while it is shown.
  function swapAsk(btns, ask, asking, text) {
    setHidden(btns, asking);
    setHidden(ask, !asking);
    if (asking) setText(ask.querySelector('.ask-text'), text);
  }

  function makeRow(kind) {
    return () => {
      const li = el('li', 'row');
      const d = el('details');
      const sum = el('summary', 'sum');
      const lead = el('span', 'lead');
      const main = el('span', 'main');
      const name = el('span', 'name');
      name.append(el('span', 'label'), el('span', 'project'));
      main.append(name, el('span', 'mark'), el('span', 'reason'), el('span', 'fail'));
      const meta = el('span', 'meta');
      const slots = el('span', 'slots');
      slots.append(el('span', 'slotcount'), document.createTextNode(' '), el('span', 'tag'));
      meta.append(slots, el('span', 'time'));
      sum.append(lead, main, meta);
      const facts = el('dl', 'facts');
      const rows = kind === 'running'
        ? [['state', 'State'], ['session', 'Session'], ['worktree', 'Folder'], ['resources', 'Holds'], ['pid', 'Process'], ['when', 'Started'], ['idle', 'Last sign of life']]
        : [['state', 'State'], ['why', 'Why it waits'], ['session', 'Session'], ['worktree', 'Folder'], ['resources', 'Wants'], ['pid', 'Process'], ['when', 'Queued'], ['idle', 'Last sign of life']];
      for (const [id, text] of rows) {
        const dt = el('dt', `f-${id}`, text);
        const dd = el('dd', `f-${id}${id === 'session' || id === 'worktree' ? ' mono' : ''}`);
        facts.append(dt, dd);
      }
      // Controls. Each action is one button made from the job's `actions` list (see updateControls), so a new action needs no change here.
      const ctl = el('div', 'ctl');
      // The question before a cancel sits in the row, in place of the buttons: no browser dialog.
      const ask = makeAsk('Cancel the job', () => { if (li.dataset.busy !== '1') confirmCancel(li); }, () => closeAsk(li, true), kind === 'running' ? 'Keep it running' : 'Keep it');
      ctl.append(el('div', 'ctl-btns'), ask, el('p', 'ctl-msg small'), el('p', 'ctl-note muted small'));
      li._kind = kind;
      d.append(sum);
      d.append(ctl);
      d.append(facts);
      // The handle for dragging sits beside the row, outside the summary, so it never opens or closes the job.
      const actions = el('div', 'row-actions');
      actions.dataset.slot = 'actions';
      if (kind === 'waiting') {
        const h = el('button', 'handle', ':::');
        h.type = 'button';
        h.title = 'Drag to change its place in line. The buttons in the opened job do the same.';
        h.setAttribute('aria-label', 'Drag to change its place in line (or open the job and use the buttons)');
        h.addEventListener('dragstart', (e) => dragStart(e, li));
        h.addEventListener('dragend', (e) => dragEnd(e, li));
        actions.append(h);
      }
      li.append(d, actions);
      return li;
    };
  }

  function fact(li, id) { return li.querySelector(`dd.f-${id}`); }
  function factRow(li, id, text, shown) {
    const dd = fact(li, id);
    const dt = li.querySelector(`dt.f-${id}`);
    setText(dd, text);
    setHidden(dd, !shown);
    setHidden(dt, !shown);
  }

  function resourcesText(job) {
    const parts = Object.entries(job.resources || {}).map(([k, v]) => (k === 'box' ? plural(v, 'box slot', 'box slots') : `${k} (${v})`));
    return parts.join(', ') || 'nothing';
  }

  function updateRow(kind, now) {
    return (li, job) => {
      const sum = li.querySelector('summary');
      const label = job.label || job.project || job.id;
      setText(sum.querySelector('.label'), label);
      setTitle(sum.querySelector('.label'), label);
      setText(sum.querySelector('.project'), job.project && job.project !== label ? job.project : '');
      const extra = namedOf(job);
      const tag = sum.querySelector('.tag');
      // A running job paused for a program outside the queue: the view's sentence stands where the state would be.
      const gpuText = kind === 'running' && job.gpuPause && typeof job.gpuPause.text === 'string' && job.state === 'running' ? job.gpuPause.text : '';
      const note = gpuText || (job.state !== 'running' && job.state !== 'waiting' ? job.state : '');
      setText(sum.querySelector('.slotcount'), slotsText(job) || (note ? extra.join(', ') : ''));
      const tagText = note || extra.join(', ');
      setText(tag, tagText);
      setHidden(tag, !tagText);
      setClass(tag, note ? (gpuText || job.state === 'paused' ? 'tag warn' : 'tag bad') : 'tag');
      const lead = sum.querySelector('.lead');
      const since = kind === 'running' ? job.startedAt : job.queuedAt;
      setText(sum.querySelector('.time'), since !== null && since !== undefined && now !== null ? fmtDur(now - since) : '');
      if (kind === 'running') {
        const dot = lead.firstChild && lead.firstChild.classList ? lead.firstChild : lead.appendChild(el('span', 'dot'));
        setClass(dot, `dot c${colorFor(job.id)}`);
      } else {
        setText(lead, job.position === null || job.position === undefined ? '' : String(job.position));
        const reasons = Array.isArray(job.blockedBy) ? job.blockedBy : [];
        const r = sum.querySelector('.reason');
        setText(r, reasons[0] || '');
        setHidden(r, !reasons[0]);
        const why = fact(li, 'why');
        const joined = reasons.join('\n');
        if (why.dataset.joined !== joined) {
          why.dataset.joined = joined;
          why.replaceChildren(...reasons.map((t) => el('div', '', t)));
        }
        factRow(li, 'why', why.textContent, reasons.length > 1);
      }
      // A pause is already said by the mark and the reason; the State line is for the other odd states.
      factRow(li, 'state', gpuText || (job.state === 'running' || job.state === 'waiting' || job.state === 'paused' ? '' : stateWords(job.state)), Boolean(gpuText) || (Boolean(note) && job.state !== 'paused'));
      setText(fact(li, 'session'), job.session || 'not known');
      setText(fact(li, 'worktree'), job.worktree || 'not known');
      setText(fact(li, 'resources'), resourcesText(job));
      setText(fact(li, 'pid'), job.pid === null || job.pid === undefined ? 'not known' : String(job.pid));
      setText(fact(li, 'when'), since ? fmtClock(since, true) : 'not known');
      setText(fact(li, 'idle'), gpuText ? 'paused on purpose, not idle' : job.idleMs === null || job.idleMs === undefined ? 'not known' : `${fmtDur(job.idleMs)} ago`);
      if (kind === 'waiting') updateControls(li, job, now);
      else updateRunControls(li, job, now);
    };
  }

  // ---------- controls ----------

  const MSG_MS = 20000;
  const PAUSE_DEFAULT_MS = 60 * 60000; // what the Pause button asks for (actions.mjs DEFAULT_PAUSE_MIN)

  function markText(job, now) {
    const parts = [];
    if (job.front) parts.push('moved to the front by you');
    else if (job.moved) parts.push('moved by you');
    if (job.pausedBy === 'you') {
      const left = num(job.pausedUntil) !== null ? fmtSpan(job.pausedUntil - now) : null;
      parts.push(left === null ? 'paused by you' : `paused by you for ${left}`);
    }
    if (app.cancelling.has(job.id)) return 'Asked to cancel';
    return parts.join(', ');
  }

  function updateControls(li, job, now) {
    li._job = job;
    const mark = li.querySelector('.mark');
    const m = markText(job, now);
    setText(mark, m);
    setHidden(mark, !m);
    const on = app.controls.enabled && job.actions && typeof job.actions === 'object';
    const handle = li.querySelector('.handle');
    const canDrag = Boolean(on && job.canDrag);
    setHidden(handle, !canDrag);
    if (handle.draggable !== canDrag) handle.draggable = canDrag;
    // Buttons: only the actions that work now; the ones that cannot say why instead (one line, no dead buttons).
    const cancelling = app.cancelling.has(job.id);
    // Cancel goes last, set apart from the others; once asked, the job shows "Cancelling" and has no Cancel button.
    const acts = (on ? Object.entries(job.actions) : []).filter(([name]) => !(name === 'cancel' && cancelling));
    acts.sort((x, y) => (x[0] === 'cancel') - (y[0] === 'cancel'));
    const canCancel = acts.some(([name, a]) => name === 'cancel' && a.ok);
    if (app.ask === job.id && !canCancel) app.ask = null; // the job started or cannot be cancelled now: no question left to ask
    const asking = app.ask === job.id;
    const sig = JSON.stringify([on, acts.filter(([, a]) => a.ok).map(([name, a]) => [name, a.label])]);
    const btns = li.querySelector('.ctl-btns');
    const askBox = li.querySelector('.ctl-ask');
    const hadAsk = document.activeElement && askBox.contains(document.activeElement);
    if (btns.dataset.sig !== sig) {
      btns.dataset.sig = sig;
      const had = document.activeElement && btns.contains(document.activeElement) ? document.activeElement.dataset.act : null;
      btns.replaceChildren(...acts.filter(([, a]) => a.ok).map(([name, a]) => {
        const b = el('button', name === 'cancel' ? 'btn btn-cancel' : 'btn', a.label);
        b.type = 'button';
        b.dataset.act = name;
        b.addEventListener('click', () => { if (name === 'cancel') openAsk(li); else doAction(li, li._job, name); });
        return b;
      }));
      // The same button if it is still there, else the row's first button (after "To the front" that one is gone), else the heading.
      if (had) { const again = btns.querySelector(`[data-act="${had}"]`); (again || btns.querySelector('button') || li.querySelector('summary')).focus({ preventScroll: true }); }
    }
    // The question takes the place of the buttons, in the same row.
    swapAsk(btns, askBox, asking, `Cancel ${job.label || job.id}? Its command will not run. The session that started it is told it was cancelled.`);
    if (hadAsk && !asking) (cancelling ? li.querySelector('summary') : btns.querySelector('button') || li.querySelector('summary')).focus({ preventScroll: true });
    const why = on ? [...new Set(acts.filter(([, a]) => !a.ok).map(([, a]) => a.why))] : [app.controls.why || 'View only.'];
    setText(li.querySelector('.ctl-note'), why.join(' '));
    const msg = app.msgs.get(job.id) ?? (job.tid ? app.msgs.get(job.tid) : undefined); // a refused cancel is kept under the ticket id; the running row is keyed by the lease id
    // A pause says itself through the mark and the reason; its "done" message would be a fourth saying. A cancel's line names the job.
    const live = msg && Date.now() - msg.at < MSG_MS && !(msg.ok && msg.act === 'pause') ? msg : null;
    const ctlMsg = li.querySelector('.ctl-msg');
    setText(ctlMsg, live ? live.text : '');
    ctlMsg.dataset.ok = live && live.ok ? '1' : '0';
    setHidden(ctlMsg, !live);
    const fail = li.querySelector('.fail');
    setText(fail, live && !live.ok ? live.text : '');
    setHidden(fail, !(live && !live.ok));
    const busy = li.dataset.busy === '1';
    // aria-disabled, not disabled: a disabled button drops the keyboard focus to the page. A press while busy is ignored in doAction.
    for (const b of btns.children) setBusy(b, busy);
    for (const b of askBox.querySelectorAll('button')) setBusy(b, busy);
  }


  // ---------- controls of a running job: Slow down / Normal speed, and Cancel with its question ----------

  const SLOW_HINT = 'It keeps running with very little processor time and keeps its place in the queue.'; // only when the job's wrapper did not say how many cores
  const READ_OFF = 'The last reading failed, so the buttons are switched off until a good reading is back.';
  const LOOK = 'Look at the list in a few seconds.';
  const ASKED = 'Asked to cancel. This line changes when a reading confirms it.';
  const CANCEL_READS = 3; // readings (about 6 s) with the job still there and not cancelling before the page stops saying it was asked
  const runAsk = (job) => `Cancel ${job.label || job.id}? Everything it started ends now, except programs other jobs may use. Its work so far is lost.`;

  function runMark(job) {
    const c = job.control && typeof job.control === 'object' ? job.control : {};
    if (c.cancelling) return 'Cancelling'; // a reading said so
    if (app.cancelling.has(job.id)) return 'Asked to cancel'; // only asked: no reading has confirmed it yet
    return typeof c.label === 'string' ? c.label : '';
  }

  function updateRunControls(li, job, now) {
    li._job = job;
    const c = job.control && typeof job.control === 'object' ? job.control : {};
    const can = c.can && typeof c.can === 'object' ? c.can : {};
    const why = c.why && typeof c.why === 'object' ? c.why : {};
    const on = Boolean(app.controls.enabled);
    const cancelling = app.cancelling.has(job.id) || c.cancelling === true;
    const mark = li.querySelector('.mark');
    const m = runMark(job);
    setText(mark, m);
    setHidden(mark, !m);
    const showCancel = on && can.cancel === true && !cancelling;
    const showSlow = on && can.slow === true && !cancelling;
    const showNormal = on && can.normal === true && !cancelling;
    if (app.ask === job.id && !showCancel) app.ask = null; // the job ended, is being cancelled or cannot be cancelled now: no question left to ask
    const asking = app.ask === job.id;
    const hint = typeof c.hint === 'string' && c.hint ? c.hint : '';
    const sig = JSON.stringify([showSlow, showNormal, showCancel, hint]);
    const btns = li.querySelector('.ctl-btns');
    const askBox = li.querySelector('.ctl-ask');
    const hadAsk = document.activeElement && askBox.contains(document.activeElement);
    if (btns.dataset.sig !== sig) {
      btns.dataset.sig = sig;
      const had = document.activeElement && btns.contains(document.activeElement) ? document.activeElement.dataset.act : null;
      const make = (name, text, cls) => {
        const b = el('button', cls, text);
        b.type = 'button';
        b.dataset.act = name;
        b.addEventListener('click', () => { if (name === 'cancel-run') openAsk(li); else doAction(li, li._job, name); });
        return b;
      };
      const items = [];
      if (showSlow) { // the button with its one line under it, so the line reads as the button's own
        const g = el('div', 'ctl-slow');
        g.append(make('slow-run', 'Slow down', 'btn'), el('p', 'ctl-hint muted small', hint || SLOW_HINT));
        items.push(g);
      }
      if (showNormal && hint) { // the same wording once it is on
        const g = el('div', 'ctl-slow');
        g.append(make('normal-run', 'Normal speed', 'btn'), el('p', 'ctl-hint muted small', hint));
        items.push(g);
      } else if (showNormal) items.push(make('normal-run', 'Normal speed', 'btn'));
      if (showCancel) items.push(make('cancel-run', 'Cancel', 'btn btn-cancel'));
      btns.replaceChildren(...items);
      if (had) { const again = btns.querySelector('[data-act="' + had + '"]'); (again || btns.querySelector('button') || li.querySelector('summary')).focus({ preventScroll: true }); }
    }
    swapAsk(btns, askBox, asking, runAsk(job));
    if (hadAsk && !asking) (btns.querySelector('button') || li.querySelector('summary')).focus({ preventScroll: true });
    // What it cannot do says why, once; what is going on with it (left alone, still running) comes with it.
    const says = [];
    if (!on) says.push(app.controls.why || 'View only.');
    else if (!cancelling) for (const t of [why.cancel, why.slow]) if (typeof t === 'string' && t && !says.includes(t)) says.push(t);
    for (const t of Array.isArray(c.notes) ? c.notes : []) if (typeof t === 'string' && t && !says.includes(t)) says.push(t);
    setText(li.querySelector('.ctl-note'), says.join(' '));
    let msg = app.msgs.get(job.id) ?? (job.tid ? app.msgs.get(job.tid) : undefined);
    // "It shows here in a moment" goes once the row shows it.
    if (msg && msg.ok && ((msg.act === 'slow-run' && c.slowed === true) || (msg.act === 'normal-run' && c.slowed === false))) { app.msgs.delete(job.id); msg = null; }
    const live = msg && Date.now() - msg.at < MSG_MS ? msg : null;
    const ctlMsg = li.querySelector('.ctl-msg');
    setText(ctlMsg, live ? live.text : '');
    ctlMsg.dataset.ok = live && live.ok ? '1' : '0';
    setHidden(ctlMsg, !live);
    const fail = li.querySelector('.fail');
    setText(fail, live && !live.ok ? live.text : '');
    setHidden(fail, !(live && !live.ok));
    const busy = li.dataset.busy === '1';
    for (const b of li.querySelectorAll('.ctl-btns button')) setBusy(b, busy);
    for (const b of askBox.querySelectorAll('button')) setBusy(b, busy);
  }

  // The row's controls, whichever kind of row it is.
  function paintControls(li, job, now) {
    if (li._kind === 'running') updateRunControls(li, job, now); else updateControls(li, job, now);
  }

  // The buttons of the rows look switched off while the reading is failed (and are put back at the first good one).
  function switchButtons(off) {
    for (const list of [ui.running, ui.waiting]) {
      for (const sel of ['.ctl-btns button', '.ctl-ask button']) {
        for (const b of list.querySelectorAll(sel)) {
          const li = b.closest ? b.closest('li') : null;
          if (off) b.setAttribute('aria-disabled', 'true');
          else if (!li || li.dataset.busy !== '1') b.removeAttribute('aria-disabled');
        }
      }
    }
  }

  function openAsk(li) {
    const job = li._job;
    if (!job || li.dataset.busy === '1') return;
    app.ask = job.id;
    paintControls(li, job, app.lastGoodAt || Date.now());
    const no = li.querySelector('button[data-ask="no"]');
    if (no) no.focus({ preventScroll: true }); // the safe answer is the one with focus
  }
  function closeAsk(li, refocus) {
    const job = li._job;
    app.ask = null;
    if (job) paintControls(li, job, app.lastGoodAt || Date.now());
    if (refocus) { const b = li.querySelector('.ctl-btns button[data-act="' + (li._kind === 'running' ? 'cancel-run' : 'cancel') + '"]') || li.querySelector('summary'); if (b) b.focus({ preventScroll: true }); }
    flushDeferred();
  }
  function confirmCancel(li) {
    const job = li._job;
    if (job) doAction(li, job, li._kind === 'running' ? 'cancel-run' : 'cancel');
  }

  function setBusy(b, busy) {
    if (busy) b.setAttribute('aria-disabled', 'true');
    else b.removeAttribute('aria-disabled');
  }

  // The row changes at once; the server's answer then settles it (or puts it back, with the reason).
  function optimistic(li, name, job) {
    const ul = li.parentNode;
    const focus = document.activeElement;
    const jobAfter = (from, step) => { let n = step(from); while (n && isResultRow(n)) n = step(n); return n; }; // a result line is no job: moves skip it
    const firstJob = (() => { let n = ul.firstElementChild; while (n && isResultRow(n)) n = n.nextElementSibling; return n; })();
    if (name === 'move-up' && jobAfter(li, (n) => n.previousElementSibling)) ul.insertBefore(li, jobAfter(li, (n) => n.previousElementSibling));
    else if (name === 'move-down' && jobAfter(li, (n) => n.nextElementSibling)) jobAfter(li, (n) => n.nextElementSibling).after(li);
    else if (name === 'front' && firstJob) ul.insertBefore(li, firstJob);
    else if (name === 'pause') { setText(li.querySelector('.mark'), `paused by you for ${fmtSpan(PAUSE_DEFAULT_MS)}`); setHidden(li.querySelector('.mark'), false); }
    else if (name === 'resume') { setText(li.querySelector('.mark'), ''); setHidden(li.querySelector('.mark'), true); }
    if (focus && focus.isConnected) focus.focus({ preventScroll: true });
  }

  async function doAction(li, job, name, extra = {}) {
    if (!job || li.dataset.busy === '1' || app.gone) return;
    if (app.readFailed) { // nothing is sent on an old reading
      app.ask = null;
      app.msgs.set(job.id, { ok: false, text: READ_OFF, at: Date.now(), act: name });
      paintControls(li, job, app.lastGoodAt || Date.now());
      return;
    }
    li.dataset.busy = '1';
    app.msgs.delete(job.id);
    for (const b of li.querySelectorAll('.ctl-btns button')) setBusy(b, true);
    if (name !== 'place') optimistic(li, name, job);
    let out;
    try {
      const res = await post('/api/action', { action: name, id: job.id, queuedAt: job.queuedAt, startedAt: job.startedAt, label: job.label, ...extra });
      try { out = await res.json(); } catch (e) { out = null; }
      if (!out || typeof out !== 'object') out = { ok: false, message: `The queue app gave an unreadable answer (status ${res.status}), so it is not known whether it was done. ${LOOK}`, unknown: true };
    } catch (e) {
      out = { ok: false, message: `The queue app did not answer, so it is not known whether it was done. ${LOOK}`, unknown: true };
    }
    delete li.dataset.busy;
    // Whatever the answer carried (a view or not), the row's buttons are usable again now; a reading that follows may change them.
    for (const b of li.querySelectorAll('button')) setBusy(b, false);
    if (name === 'cancel' || name === 'cancel-run') {
      app.ask = null;
      if (out.ok === true) { // "Asked to cancel" stays until a reading says more
        const kind = name === 'cancel-run' ? 'running' : 'waiting';
        const list = app.lastGood && Array.isArray(app.lastGood[kind]) ? app.lastGood[kind] : [];
        const e = { kind, reads: 0, lastAt: app.lastGood ? app.lastGood.at : null, saw: false, label: job.label || job.id, at: Math.max(0, list.findIndex((j) => j.id === job.id)), startedAt: num(job.startedAt), queuedAt: num(job.queuedAt) };
        app.cancelling.set(job.id, e);
        dropResult(job.id); // a new ask is a new cancel
      }
    }
    let said = out.message || (out.ok ? 'Done.' : 'It could not be done.');
    // "Done" for a cancel means the queue was asked; only a reading can say more.
    if (out.ok === true && (name === 'cancel' || name === 'cancel-run')) said = ASKED;
    app.msgs.set(job.id, { ok: out.ok === true, text: said, at: Date.now(), act: name });
    const view = out.view && typeof out.view === 'object' && out.view.ok !== false ? out.view : app.lastGood;
    if (view) { app.deferred = null; renderQueue(view, true, true); }
    if (out.unknown) pollQueue(); // it may have been done: read again
  }

  // Stop new jobs / let them start again: no job, so no row; the answer shows in the strip's place until the next reading.
  async function globalAction(name, extra) {
    if (app.stopBusy || app.gone || !app.controls.enabled) return;
    if (app.readFailed) { app.stopMsg = { text: READ_OFF, at: Date.now() }; if (app.lastGood) renderQueue(app.lastGood, true); return; }
    if (name === 'stop' && app.stopped) return;
    app.stopBusy = true;
    for (const b of [ui.stopBtn, ui.stripBtn]) b.setAttribute('aria-disabled', 'true');
    let out;
    try {
      const res = await post('/api/action', { action: name, ...extra });
      try { out = await res.json(); } catch (e) { out = null; }
      if (!out || typeof out !== 'object') out = { ok: false, message: `The queue app gave an unreadable answer (status ${res.status}), so it is not known whether it was done. ${LOOK}`, unknown: true };
    } catch (e) {
      out = { ok: false, message: `The queue app did not answer, so it is not known whether it was done. ${LOOK}`, unknown: true };
    }
    app.stopBusy = false;
    ui.stripBtn.removeAttribute('aria-disabled');
    if (!(app.stopped && name === 'stop')) ui.stopBtn.removeAttribute('aria-disabled');
    app.stopMsg = out.ok ? null : { text: out.message || 'It could not be done.', at: Date.now() };
    const own = out.view && typeof out.view === 'object' && out.view.ok !== false ? out.view : null;
    let view = own || app.lastGood;
    // Answered with no view: the strip shows the new state at once (the way back, or the stop); the next reading has the real one.
    if (out.ok && !own && view) view = { ...view, stop: name === 'stop' ? { at: Date.now(), until: Date.now() + (Number(extra && extra.minutes) || 60) * 60000, notCovered: 0 } : null };
    if (view) { app.deferred = null; renderQueue(view, true); }
    if (out.ok || out.unknown) pollQueue();
  }

  // A click is a press and a release on the same element. A redraw between the two (rows moved, buttons replaced) loses it, so
  // while a button, a handle or a row heading is held down the new reading waits, and is drawn right after the release.
  function pressStart(e) {
    const t = e.target && e.target.closest ? e.target.closest('button, summary') : null;
    if (!t) return;
    app.pressed = true;
    clearTimeout(app.pressTimer);
    app.pressTimer = setTimeout(pressEnd, 4000); // a release the page never sees (pointer left the window) must not freeze it
  }
  function pressEnd() {
    clearTimeout(app.pressTimer);
    if (!app.pressed) return;
    app.pressed = false;
    flushDeferred();
    flushOutside();
  }

  // Dragging by the handle. While a drag is on, new readings wait (app.deferred), so the list does not jump under the pointer.
  function dragStart(e, li) {
    if (!li._job || !li._job.canDrag || li.dataset.busy === '1') { e.preventDefault(); return; }
    let after = li.nextElementSibling;
    while (after && isResultRow(after)) after = after.nextElementSibling;
    app.drag = { li, next: after };
    try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', li._job.id); e.dataTransfer.setDragImage(li, 12, 12); } catch (x) { /* older browser */ }
    li.classList.add('dragging');
  }
  function dragOver(e) {
    if (!app.drag) return;
    e.preventDefault();
    const li = app.drag.li;
    const rows = Array.from(ui.waiting.children).filter((r) => r !== li && !isResultRow(r));
    const after = rows.find((r) => { const b = r.getBoundingClientRect(); return e.clientY < b.top + b.height / 2; });
    const want = after || null;
    if (li.nextElementSibling !== want) ui.waiting.insertBefore(li, want);
  }
  function dragEnd(e, li) {
    const d = app.drag;
    app.drag = null;
    app.pressed = false;
    clearTimeout(app.pressTimer);
    li.classList.remove('dragging');
    if (!d) return;
    const dropped = e.dataTransfer && e.dataTransfer.dropEffect !== 'none';
    let next = li.nextElementSibling;
    while (next && isResultRow(next)) next = next.nextElementSibling; // the job it is dropped before, never a result line
    if (!dropped || next === d.next) {
      if (next !== d.next) ui.waiting.insertBefore(li, d.next);
      flushDeferred();
      return;
    }
    doAction(li, li._job, 'place', { before: next ? next.dataset.key : null });
  }

  function stateWords(s) {
    if (s === 'stale') return 'Looks stale: the queue has lost track of its process.';
    if (s === 'stuck') return 'Looks stuck: no sign of work for a long time.';
    if (s === 'paused') return 'Paused.';
    return s;
  }

  function renderBar(bar, parts, whole) {
    syncList(bar, parts, (p) => p.key, () => document.createElement('span'), (n, p) => {
      n.dataset.key = p.key;
      setClass(n, p.cls);
      const w = `${pct(p.value, whole)}%`;
      if (n.style.width !== w) n.style.width = w;
      setTitle(n, p.title);
    });
  }

  function renderSummary(view, now) {
    const box = view.box || {};
    const cap = num(box.capacity);
    const held = num(box.held);
    const free = num(box.free);
    const lost = num(box.lost) || 0;
    if (cap === null || held === null) {
      app.boxSig = null;
      setText(ui.boxText, 'Not known');
      renderBar(ui.boxBar, [], 1);
    } else {
      const waiting = Array.isArray(view.waiting) ? view.waiting.length : 0;
      // The main figure, then one short fact per piece: a fact never breaks inside itself, so a narrow screen wraps between facts.
      const facts = [];
      if (free !== null) facts.push(`${free} free`);
      if (lost > 0) facts.push(`${plural(lost, 'slot', 'slots')} lost to work outside the queue`);
      if (waiting) facts.push(`${waiting} waiting`);
      const sig = `${held}|${cap}|${facts.join('|')}`;
      if (app.boxSig !== sig) {
        app.boxSig = sig;
        const dim = el('span', 'dim');
        for (const t of facts) dim.appendChild(el('span', 'fact', t));
        ui.boxText.replaceChildren(el('span', 'fig', `${held} of ${cap} slots in use`), dim);
      }
      const whole = Math.max(cap, held);
      const parts = [];
      let sum = 0;
      for (const j of view.running || []) {
        const u = num(j.resources && j.resources.box);
        if (u > 0) { sum += u; parts.push({ key: j.id, cls: `c${colorFor(j.id)}`, value: u, title: `${j.label || j.id}: ${plural(u, 'slot', 'slots')}` }); }
      }
      if (held > sum) parts.push({ key: 'other', cls: 'other', value: held - sum, title: `Other holders: ${plural(held - sum, 'slot', 'slots')}` });
      if (lost > 0) parts.push({ key: 'lost', cls: 'lost', value: lost, title: `${plural(lost, 'slot', 'slots')} lost to work outside the queue` });
      renderBar(ui.boxBar, parts, whole);
      ui.boxBar.setAttribute('aria-label', `${held} of ${cap} box slots in use${lost > 0 ? `, ${plural(lost, 'slot', 'slots')} lost to work outside the queue` : ''}`);
    }

    // One strip with a fixed place above the lists, always there, the same height either way (see app.css). The machine-is-full wording
    // shows after a few readings that say full and goes after a few that do not, so it does not flicker.
    const fullText = view.full && typeof view.full.text === 'string' ? view.full.text : '';
    app.full = Steady.stepFull(app.full, Boolean(fullText));
    if (fullText) app.fullText = fullText;
    const full = app.full.shown && Boolean(app.fullText);
    // A stop by you comes first; it is the reason nothing starts.
    const stop = view.stop && typeof view.stop === 'object' && num(view.stop.until) !== null ? view.stop : null;
    app.stopped = Boolean(stop);
    let stripText = full ? app.fullText : ROOM_TEXT;
    let mode = full ? 'full' : 'room';
    if (stop) {
      mode = 'stop';
      stripText = `New jobs are stopped until ${fmtHM(stop.until)}. Running jobs carry on.`;
      const nc = num(stop.notCovered) || 0;
      if (nc > 0) stripText += ` ${nc === 1 ? '1 waiting job' : nc + ' waiting jobs'} can't be stopped from here and may still start.`;
    }
    // The answer to a refused stop or restart shows here for a while, in the same place.
    if (app.stopMsg && Date.now() - app.stopMsg.at < MSG_MS) stripText = app.stopMsg.text;
    setText(ui.stripText, stripText);
    if (ui.strip.dataset.mode !== mode) ui.strip.dataset.mode = mode;
    setHidden(ui.stripBtn, !(stop && app.controls.enabled));
    setHidden(ui.stopCtl, !app.controls.enabled);
    if (stop) ui.stopBtn.setAttribute('aria-disabled', 'true'); else ui.stopBtn.removeAttribute('aria-disabled');
    setTitle(ui.stopBtn, stop ? 'New jobs are already stopped. Use "Let them start again" first to change the time.' : '');

    const cpu = view.cpu || {};
    const busy = num(cpu.busy);
    const cores = num(cpu.cores);
    const outside = num(cpu.outside);
    if (busy === null || cores === null) {
      setText(ui.cpuText, cores === null ? 'Not known' : `${cores} cores`);
      setText(ui.cpuNote, 'The busy-core reading is not available yet.');
      renderBar(ui.cpuBar, [], 1);
    } else {
      setText(ui.cpuText, `${busy} of ${cores} cores busy`);
      const out = outside === null ? 0 : Math.min(outside, busy);
      renderBar(ui.cpuBar, [
        { key: 'ours', cls: 'ours', value: Math.max(0, busy - out), title: `Queue jobs: ${round1(Math.max(0, busy - out))} cores` },
        { key: 'outside', cls: 'outside', value: out, title: `Outside the queue: ${round1(out)} cores` },
      ], cores);
      setText(ui.cpuNote, outside === null ? 'How much of this is outside the queue is not known.' : `${round1(Math.max(0, busy - out))} used by queue jobs, ${round1(out)} outside the queue.`);
      ui.cpuBar.setAttribute('aria-label', `${busy} of ${cores} cores busy`);
    }

    const named = Array.isArray(view.named) ? view.named : [];
    setHidden(ui.namedEmpty, named.length > 0);
    setText(ui.namedEmpty, 'No named slots are in use right now.');
    syncList(ui.named, named, (n) => n.name, () => {
      const li = el('li');
      li.append(el('span', 'nm-name'), el('span', 'pips'), el('span', 'nm-who'));
      return li;
    }, (li, n) => {
      setText(li.querySelector('.nm-name'), n.name);
      const pips = li.querySelector('.pips');
      const capN = num(n.capacity) || 0;
      const heldN = num(n.held) || 0;
      if (capN <= 16) {
        while (pips.children.length < capN) pips.appendChild(el('span'));
        while (pips.children.length > capN) pips.lastChild.remove();
        Array.from(pips.children).forEach((p, i) => setClass(p, i < heldN ? 'on' : ''));
      } else pips.replaceChildren();
      const who = (n.holders || []).map((h) => h.label).filter(Boolean);
      const text = who.length ? `${heldN} of ${capN} in use, held by ${who.join(', ')}` : `${heldN} of ${capN} in use, free`;
      setText(li.querySelector('.nm-who'), text);
      setTitle(li.querySelector('.nm-who'), text);
    });
  }

  // The mouse or the keyboard is on an opened waiting job's buttons: the list must not move. See Steady.readingWaits.
  function onWaitingButtons() {
    const a = document.activeElement;
    return Boolean(a && a.closest && (a.closest('#waiting .ctl') || a.closest('#running .ctl')));
  }
  function readingMustWait() {
    return Steady.readingWaits({ drag: Boolean(app.drag), pressed: app.pressed, hover: app.hover, lastMove: app.lastMove, focus: onWaitingButtons() || app.ask !== null, since: app.deferredSince, now: Date.now() });
  }
  // After a release, a mouse that left or a focus that moved: draw the reading that waited, unless something still holds it.
  function flushDeferred() {
    if (!app.deferred || readingMustWait()) return;
    const v = app.deferred;
    app.deferred = null;
    renderQueue(v);
  }

  function renderQueue(view, force, own) {
    if (!force && readingMustWait()) {
      if (app.deferredSince === null) app.deferredSince = Date.now();
      app.deferred = view;
      return;
    }
    app.deferredSince = null;
    app.deferred = null;
    const at = num(view.at);
    // A failed reading carries no controls: the last known ones stay, and nothing is sent until a good reading is back.
    if (view.ok !== false) app.controls = view.controls && typeof view.controls === 'object' ? view.controls : { enabled: false, why: '' };
    setText(ui.ctlLine, app.readFailed || view.ok === false ? READ_OFF : app.controls.enabled ? 'Controls are on. Open a waiting job to move, pause or cancel it, or drag it by its handle. Open a running job to slow it down or cancel it.' : (app.controls.why || 'View only.'));
    ui.ctlLine.dataset.mode = app.controls.enabled && !app.readFailed && view.ok !== false ? 'on' : 'view';
    if (view.ok === false) {
      setState('failed');
      document.title = TITLE_NO_READING;
      switchButtons(true);
      const lines = [view.error || 'The queue could not be read.'];
      lines.push(app.lastGood ? `Showing the last good reading from ${fmtClock(app.lastGoodAt)}. Trying again every 2 seconds.` : 'Trying again every 2 seconds.');
      showBanner('warn', lines);
      setText(ui.updated, app.lastGoodAt ? `Reading failed. Last good reading at ${fmtClock(app.lastGoodAt)}.` : 'Reading failed.');
      if (!app.lastGood) {
        for (const [empty, text] of [[ui.runningEmpty, 'Nothing could be read.'], [ui.waitingEmpty, 'Nothing could be read.']]) { setText(empty, text); setHidden(empty, false); }
        app.boxSig = null;
        setText(ui.boxText, 'Not known');
        setText(ui.cpuText, 'Not known');
        setText(ui.cpuNote, '');
        setText(ui.namedEmpty, 'Not known.');
      }
      return;
    }
    app.lastGood = view;
    app.lastGoodAt = at === null ? Date.now() : at;
    if (!app.readFailed) { // a redraw of the last good reading during a failed one must not hide the failure
      setState('ok');
      hideBanner();
      setText(ui.updated, `Updated ${fmtClock(app.lastGoodAt)}`);
    }
    const now = at === null ? Date.now() : at;
    const running = Array.isArray(view.running) ? view.running : [];
    const waiting = Array.isArray(view.waiting) ? view.waiting : [];
    const ids = new Set(running.map((j) => j.id));
    for (const k of Array.from(colorOf.keys())) if (!ids.has(k)) colorOf.delete(k);

    const waitingIds = new Set(waiting.map((j) => j.id));
    if (app.ask !== null && !waitingIds.has(app.ask) && !ids.has(app.ask)) app.ask = null;
    settleCancels(view, running, waiting, own === true);
    for (const [id, m] of Array.from(app.msgs)) if (Date.now() - m.at >= MSG_MS) app.msgs.delete(id); // a line past its time is never shown again
    // The answer to a Cancel stays readable in a row of its own, where the job was, for 20 s after it has gone.
    const runItems = withResults(running, 'running');
    const waitItems = withResults(waiting, 'waiting');
    const upRun = updateRow('running', now);
    const upWait = updateRow('waiting', now);
    syncList(ui.running, runItems, (j) => j.id, (j) => (j.result ? makeResultRow() : makeRow('running')()), (li, j) => (j.result ? updateJobResultRow(li, j.result) : upRun(li, j)), ui.runningHead);
    syncList(ui.waiting, waitItems, (j) => j.id, (j) => (j.result ? makeResultRow() : makeRow('waiting')(j)), (li, j) => (j.result ? updateJobResultRow(li, j.result) : upWait(li, j)), ui.waitingHead);
    setText(ui.runningEmpty, 'Nothing is running.');
    setText(ui.waitingEmpty, 'Nothing is waiting.');
    setHidden(ui.runningEmpty, running.length > 0);
    setHidden(ui.waitingEmpty, waiting.length > 0);
    setText(ui.runningCount, String(running.length));
    setText(ui.waitingCount, String(waiting.length));
    renderSummary(view, now);
    document.title = app.readFailed ? TITLE_NO_READING : `Resource queue: ${running.length} running, ${waiting.length} waiting`;
  }

  // What the readings say about the cancels that were asked: confirmed (the job shows "Cancelling"), refused or not taken up
  // (the job is there and is not being cancelled), or over (the job is gone, or a waiting one now runs).
  function settleCancels(view, running, waiting, own) {
    const records = Array.isArray(view.cancels) ? view.cancels : [];
    for (const [id, e] of Array.from(app.cancelling)) {
      if (!own && view.at !== e.lastAt) { e.reads += 1; e.lastAt = view.at; }
      const r = running.find((j) => j.id === id || (e.kind === 'waiting' && j.tid === id)); // a waiting job's id is its ticket; its lease carries it as tid
      const w = waiting.find((j) => j.id === id);
      const say = (text) => { // a job that started under its own lease id has a row keyed by that id: the line goes there too
        const m = { ok: false, text, at: Date.now(), act: 'cancel' };
        app.msgs.set(id, m);
        if (r && r.id !== id) app.msgs.set(r.id, m);
      };
      const here = r || w;
      if (here) { // where the job is, and when it began, for the result line and its record
        const list = r ? running : waiting;
        e.at = list.indexOf(here);
        if (here.label) e.label = here.label;
        if (r && num(r.startedAt) !== null) e.startedAt = r.startedAt;
        if (w && num(w.queuedAt) !== null) e.queuedAt = w.queuedAt;
      }
      if (e.kind === 'waiting' && r) { // it started before the cancel reached it
        app.cancelling.delete(id);
        say(`${r.label || id} is running now. It can be cancelled here.`);
      } else if (e.kind === 'waiting' && w) {
        if (e.reads >= CANCEL_READS) { app.cancelling.delete(id); say('Its ticket is still waiting. The cancel has not taken effect. You can ask again.'); }
      } else if (e.kind === 'running' && r) {
        const c = r.control && typeof r.control === 'object' ? r.control : {};
        if (c.cancelling === true) { // a reading confirmed it: the "asked" line has done its work
          e.saw = true;
          const m = app.msgs.get(id);
          if (m && m.text === ASKED) app.msgs.delete(id);
        } else if (e.saw || e.reads >= CANCEL_READS) { // it was being cancelled and is not any more, or nothing came of the ask: refused
          app.cancelling.delete(id);
          say('It was not cancelled. You can ask again.');
        }
      } else { // the job is not in the lists any more: its result line takes the place of the job
        app.cancelling.delete(id);
        const m = app.msgs.get(id);
        if (m && m.text === ASKED) app.msgs.delete(id);
        startResult(id, e);
      }
    }
    // A line made without a record takes the recorded text when a later reading brings the record.
    for (const rs of app.results.values()) if (!rs.recorded) fillResult(rs, records);
  }

  // ---------- the result line of a cancel ----------

  const RESULT_PREFIX = '__result__:';
  const isResultRow = (n) => Boolean(n) && typeof n.dataset.key === 'string' && n.dataset.key.startsWith(RESULT_PREFIX);
  const andMore = (names, more) => (more > 0 ? [...names, `${more} more`] : names);
  const nameList = (names) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0] || '');
  const cleanNames = (x) => (Array.isArray(x) ? [...new Set(x.filter((n) => typeof n === 'string' && n))] : []);

  function startResult(id, e) {
    const rs = { id, kind: e.kind, label: e.label, at: e.at, startedAt: e.startedAt, queuedAt: e.queuedAt, text: '', ok: false, recorded: false, timer: 0 };
    fillResult(rs, []);
    rs.timer = setTimeout(function clearResult() { dropResult(id, rs); if (app.deferred) return; if (app.lastGood) renderQueue(app.lastGood); }, END_GONE_MS);
    app.results.set(id, rs);
  }
  // The record of this cancel: same id, same kind, same start (or queued) time. Without one the line says only that the job is gone.
  function fillResult(rs, records) {
    const kind = rs.kind === 'running' ? 'run' : 'wait';
    const rec = records.find((c) => c && c.id === rs.id && c.kind === kind && (kind === 'run' ? c.startedAt === rs.startedAt : c.queuedAt === rs.queuedAt));
    if (!rec) {
      rs.text = `${rs.label} is gone. The queue has no record of a cancel, so it finished on its own or its session ended.`;
      rs.ok = false;
      return;
    }
    rs.recorded = true;
    const spared = cleanNames(rec.spared);
    const left = cleanNames(rec.left);
    const sparedMore = Number.isInteger(rec.sparedMore) ? rec.sparedMore : 0;
    const leftMore = Number.isInteger(rec.leftMore) ? rec.leftMore : 0;
    const sparedText = spared.length + sparedMore > 0
      ? (spared.length === 1 && sparedMore === 0 ? `${spared[0]} keeps running; other jobs may use it.` : `${nameList(andMore(spared, sparedMore))} keep running; other jobs may use them.`)
      : '';
    if (rs.kind === 'waiting') { rs.text = `${rs.label} was cancelled. Its command was not run.`; rs.ok = true; return; }
    if (rec.how === 'left' && left.length + leftMore > 0) {
      const count = Number.isInteger(rec.leftCount) && rec.leftCount > 0 ? rec.leftCount : left.length + leftMore;
      rs.text = `${rs.label} was cancelled, but ${count} of its programs could not be ended and ${count === 1 ? 'still runs' : 'still run'}: ${nameList(andMore(left, leftMore))}.${sparedText ? ` ${sparedText}` : ''}`;
      rs.ok = false;
      return;
    }
    rs.text = `${rs.label} was cancelled. ${sparedText || 'Everything it started has ended.'}`;
    rs.ok = true;
  }
  function dropResult(id, only) {
    const rs = app.results.get(id);
    if (!rs || (only && rs !== only)) return;
    clearTimeout(rs.timer);
    app.results.delete(id);
  }
  // The list with the result lines of that kind put where their jobs were. They are no jobs: only the real list is counted.
  function withResults(list, kind) {
    const out = list.slice();
    for (const rs of Array.from(app.results.values()).filter((x) => x.kind === kind).sort((a, b) => a.at - b.at)) {
      if (list.some((j) => j.id === rs.id)) { dropResult(rs.id); continue; } // the job is back: no line for it
      out.splice(Math.min(rs.at, out.length), 0, { id: `${RESULT_PREFIX}${kind}:${rs.id}`, result: rs });
    }
    return out;
  }

  // ---------- rendering: outside the queue ----------

  function makeGroup() {
    const li = el('li', 'row group');
    const d = el('details');
    const sum = el('summary', 'sum');
    const main = el('span', 'main');
    const name = el('span', 'name');
    name.append(el('span', 'label'), el('span', 'tag'), el('span', 'project'));
    const bar = el('span', 'gbar');
    bar.appendChild(el('span'));
    main.append(name, el('span', 'why-line'), bar);
    const meta = el('span', 'meta');
    meta.append(el('span', 'gcores'), el('span', 'time'));
    sum.append(main, meta);
    const procs = el('ul', 'procs');
    const shared = el('p', 'g-shared small');
    shared.hidden = true;
    d.append(sum, makeEnd(li, null), shared, makeEndMsg(), procs);
    li.appendChild(d);
    return li;
  }

  // ---------- End for programs outside the queue ----------

  const END_MSG_MS = 30000;
  const END_GONE_MS = 20000;
  const RESULT_KEY = '__end-result__';
  const canEnd = (p) => Boolean(p) && !p.protected && num(p.pid) !== null && num(p.startedAt) !== null;
  // End has its own switch (view.controls.endEnabled; absent means on). endOnly, when set, is the one program file name End is limited to.
  const endOn = () => Boolean(app.controls.enabled) && app.controls.endEnabled !== false;
  const endOnlyName = () => (typeof app.controls.endOnly === 'string' && app.controls.endOnly ? app.controls.endOnly.toLowerCase() : null);
  const mayEnd = (p) => canEnd(p) && (endOnlyName() === null || String(p.name || '').toLowerCase() === endOnlyName());
  function sortedProcs(g) { return (Array.isArray(g.procs) ? g.procs : []).slice().sort((a, b) => (num(b.cores) || 0) - (num(a.cores) || 0)); }
  function useText(list) {
    const mem = list.reduce((a, p) => a + (num(p.memMb) || 0), 0);
    const cores = list.reduce((a, p) => a + (num(p.cores) || 0), 0);
    return `${fmtMem(mem)} of memory${cores >= 0.05 ? ` and ${fmtCores(cores)}` : ''}`;
  }
  const endWords = (g, several) => (g.kind === 'agents' ? 'The session that started it sees its command fail.'
    : `It stops at once; anything not saved in it is lost. ${several ? 'Programs they started may end with them.' : 'Programs it started may end with it.'}`);

  // The question for the whole group: what it ends, what it leaves alone (protected ones by name, and the part of the list that was cut).
  function groupQuestion(g, shown) {
    const ends = shown.filter(mayEnd);
    const name = g.name || g.key;
    const total = Math.max(num(g.count) || 0, shown.length);
    const parts = [ends.length === total
      ? `End ${name}? ${plural(ends.length, 'process uses', 'processes use')} ${useText(ends)} now.`
      : `End ${ends.length} of ${total} processes of ${name}? They use ${useText(ends)} now.`];
    const prot = shown.filter((p) => p.protected);
    if (prot.length) {
      const names = [...new Set(prot.map((p) => p.name || 'unnamed'))];
      const list = names.slice(0, 3).join(', ') + (names.length > 3 ? ` and ${names.length - 3} more` : '');
      const why = prot.length === 1 && prot[0].why ? ` (${prot[0].why})` : '';
      parts.push(`${prot.length === 1 ? 'One is protected' : `${prot.length} are protected`} and stays: ${list}${why}.`);
    }
    const noStart = shown.filter((p) => !p.protected && !canEnd(p)).length;
    if (noStart) parts.push(`${plural(noStart, 'process has', 'processes have')} no readable start time and ${noStart === 1 ? 'stays' : 'stay'}.`);
    if (total > shown.length) parts.push(`The list shows only ${shown.length} of ${total}; the other ${total - shown.length} are not touched.`);
    parts.push(endWords(g, ends.length > 1));
    return { ends, text: parts.join(' '), yes: `End ${name}` };
  }

  // One End control: the button, and the same question the cancel has (makeAsk). `pid` is null for the group.
  // The result of an End: a polite status line, in the program's row (or in a row of its own where the program was).
  function makeEndMsg() {
    const m = el('p', 'end-msg small');
    m.setAttribute('role', 'status');
    m.hidden = true;
    return m;
  }
  function makeEnd(li, pid) {
    const ctl = el('div', pid === null ? 'end-ctl g-end' : 'end-ctl p-end');
    ctl.hidden = true;
    const btns = el('div', 'end-btns');
    const b = el('button', 'btn btn-end', 'End');
    b.type = 'button';
    b.addEventListener('click', () => openEnd(li, ctl._pid ?? pid));
    btns.appendChild(b);
    ctl.append(btns, makeAsk('End', () => doEnd(), () => closeEnd(li, true)));
    return ctl;
  }

  function openEnd(li, pid) {
    if (app.endBusy || app.gone || !endOn() || !li._g) return;
    const g = li._g;
    const shown = li._shown || [];
    let ends; let text; let yes;
    if (pid === null) ({ ends, text, yes } = groupQuestion(g, shown));
    else {
      const p = shown.find((x) => x.pid === pid);
      if (!mayEnd(p)) return;
      ends = [p];
      text = `End ${p.name || 'unnamed'} (process ${p.pid})? It uses ${useText(ends)} now. ${endWords(g)}`;
      yes = `End ${p.name || 'unnamed'}`;
    }
    if (!ends.length) return;
    app.endAsk = { key: g.key || g.name, pid, items: ends.map((p) => ({ pid: p.pid, start: p.startedAt })), text, yes };
    paintGroupEnd(li);
    const ctl = pid === null ? li.querySelector('.g-end') : Array.from(li.querySelectorAll('.p-end')).find((c) => c._pid === pid);
    const no = ctl && ctl.querySelector('button[data-ask="no"]');
    if (no) no.focus({ preventScroll: true }); // the safe answer is the one with focus
  }
  function closeEnd(li, refocus) {
    const was = app.endAsk;
    app.endAsk = null;
    if (li) paintGroupEnd(li);
    if (refocus && li && was) {
      const ctl = was.pid === null ? li.querySelector('.g-end') : Array.from(li.querySelectorAll('.p-end')).find((c) => c._pid === was.pid);
      const b = (ctl && ctl.querySelector('.end-btns button')) || li.querySelector('summary');
      if (b) b.focus({ preventScroll: true });
    }
    flushOutside();
  }

  async function doEnd() {
    const a = app.endAsk;
    if (!a || app.endBusy || app.gone) return;
    app.endBusy = true;
    for (const b of ui.groups.querySelectorAll('.end-ctl button')) setBusy(b, true);
    let out;
    try {
      const res = await post('/api/action', { action: 'end', group: a.key, items: a.items });
      try { out = await res.json(); } catch (e) { out = null; }
      if (!out || typeof out !== 'object') out = { ok: false, message: `The queue app gave an unreadable answer (status ${res.status}), so it is not known what was ended. Look at the list in a few seconds.` };
    } catch (e) {
      out = { ok: false, message: 'The queue app did not answer, so it is not known what was ended. Look at the list in a few seconds.' };
    }
    app.endBusy = false;
    app.endAsk = null;
    let text = out.message || (out.ok ? 'Done.' : 'It could not be done.');
    const f = out.freed && typeof out.freed === 'object' ? out.freed : null;
    if (out.ok && f && (num(out.ended) || 0) > 0 && !/free again/.test(text)) {
      const bits = [num(f.memMb) >= 1 ? fmtMem(f.memMb) : '', num(f.cores) >= 0.05 ? fmtCores(f.cores) : ''].filter(Boolean);
      if (bits.length) text += ` About ${bits.join(' and ')} ${bits.length === 1 ? 'is' : 'are'} free again.`;
    }
    const here = Array.from(ui.groups.children).findIndex((x) => x.dataset.key === a.key);
    app.endMsg = { key: a.key, text, ok: out.ok === true, none: out.ok === true && !((num(out.ended) || 0) > 0), at: Math.max(0, here), goneAt: null };
    clearTimeout(app.endTimer);
    app.endTimer = setTimeout(clearEndMsg, END_MSG_MS);
    app.outHover = false;
    app.outDeferred = null; // an older reading would bring the ended ones back
    if (out.ok) dropEnded(a, out);
    if (app.lastOut) drawOutside(app.lastOut); // the line shows now; the new reading follows
    app.outFresh = true;
    const key = a.key;
    const li = Array.from(ui.groups.querySelectorAll('li.group')).find((x) => x.dataset.key === key);
    const back = (li && li.querySelector('summary')) || ui.outside.querySelector('summary');
    if (back) back.focus({ preventScroll: true });
    pollOutside();
  }
  // The processes the answer does not name as left alone or failed are gone: take them out of the list now, and lower the counts and sums.
  // Those named stay, each with its reason, until the message clears.
  function dropEnded(a, out) {
    const view = app.lastOut;
    if (!view || !Array.isArray(view.groups)) return;
    const stay = new Map();
    for (const l of Array.isArray(out.leftAlone) ? out.leftAlone : []) if (l && num(l.pid) !== null) stay.set(l.pid, typeof l.why === 'string' ? l.why : 'It was left alone.');
    for (const f of Array.isArray(out.failed) ? out.failed : []) if (f && num(f.pid) !== null) stay.set(f.pid, typeof f.error === 'string' && f.error ? `Could not be ended: ${f.error}` : 'It could not be ended.');
    const asked = new Set(a.items.map((it) => it.pid));
    const endedAt = Date.now();
    for (const it of a.items) if (!stay.has(it.pid)) app.ended.set(`${it.pid}@${it.start}`, { pid: it.pid, start: it.start, at: endedAt });
    app.endNotes = new Map(Array.from(stay.entries()).filter(([pid]) => asked.has(pid)));
    const groups = [];
    for (const g of view.groups) {
      if ((g.key || g.name) !== a.key || !Array.isArray(g.procs)) { groups.push(g); continue; }
      const gone = g.procs.filter((p) => asked.has(p.pid) && !stay.has(p.pid));
      const keep = g.procs.filter((p) => !gone.includes(p));
      const count = Math.max(0, (num(g.count) || 0) - gone.length);
      if (count === 0 && keep.length === 0) continue;
      const sum = (key) => gone.reduce((x, p) => x + (num(p[key]) || 0), 0);
      groups.push({ ...g, procs: keep, count, cores: Math.max(0, Math.round(((num(g.cores) || 0) - sum('cores')) * 1000) / 1000), memMb: Math.max(0, Math.round((num(g.memMb) || 0) - sum('memMb'))) });
    }
    app.lastOut = { ...view, groups };
  }
  // An older reading (the server's cache) can still carry what was ended. Take the ended ones out of every reading, with counts and sums lowered,
  // until a reading no longer has them. A reading taken more than 10 s after the End (its own "at") that still has one shows it again: it is really there.
  const ENDED_STALE_MS = 10000;
  function withoutEnded(view) {
    if (!app.ended.size || !view || view.ok === false || !Array.isArray(view.groups)) return view;
    const rt = num(view.at) !== null ? num(view.at) : Date.now();
    const seen = new Set();
    for (const g of view.groups) for (const p of Array.isArray(g.procs) ? g.procs : []) { const k = `${p.pid}@${p.startedAt}`; if (app.ended.has(k)) seen.add(k); }
    for (const [k, e] of Array.from(app.ended.entries())) if (!seen.has(k) || rt > e.at + ENDED_STALE_MS) app.ended.delete(k);
    if (!app.ended.size) return view;
    const groups = [];
    for (const g of view.groups) {
      if (!Array.isArray(g.procs)) { groups.push(g); continue; }
      const gone = g.procs.filter((p) => app.ended.has(`${p.pid}@${p.startedAt}`));
      if (!gone.length) { groups.push(g); continue; }
      const keep = g.procs.filter((p) => !gone.includes(p));
      const count = Math.max(0, (num(g.count) || 0) - gone.length);
      if (count === 0 && keep.length === 0) continue;
      const sum = (key) => gone.reduce((x, p) => x + (num(p[key]) || 0), 0);
      groups.push({ ...g, procs: keep, count, cores: Math.max(0, Math.round(((num(g.cores) || 0) - sum('cores')) * 1000) / 1000), memMb: Math.max(0, Math.round((num(g.memMb) || 0) - sum('memMb'))) });
    }
    return { ...view, groups };
  }
  function clearEndMsg() {
    app.endMsg = null;
    app.endNotes = null;
    if (app.lastOut) drawOutside(app.lastOut);
  }

  // Show or hide one End control and its question; the question's words stay what they were when it was opened.
  function paintEnd(ctl, li, key, pid, show, label) {
    const asking = app.endAsk !== null && app.endAsk.key === key && app.endAsk.pid === pid;
    const btns = ctl.querySelector('.end-btns');
    const ask = ctl.querySelector('.ctl-ask');
    const b = btns.querySelector('button');
    const had = document.activeElement && ask.contains(document.activeElement);
    swapAsk(btns, ask, asking, asking ? app.endAsk.text : '');
    if (asking) setText(ask.querySelector('button[data-ask="yes"]'), app.endAsk.yes);
    else setHidden(btns, !show);
    setHidden(ctl, !asking && !show);
    if (b.getAttribute('aria-label') !== label) b.setAttribute('aria-label', label);
    for (const x of [b, ...ask.querySelectorAll('button')]) setBusy(x, app.endBusy);
    if (had && !asking) (show ? b : li.querySelector('summary')).focus({ preventScroll: true });
  }
  function paintGroupEnd(li) {
    const g = li._g;
    if (!g) return;
    const key = g.key || g.name;
    const shown = li._shown || [];
    const on = endOn();
    // A runtime many programs share: no End for the whole group, a sentence in its place; each process keeps its own End.
    const shared = g.shared === true;
    // With endOnly the group has End only where every one of its processes has it (and the list shows all of them).
    const every = endOnlyName() === null || (shown.length > 0 && shown.every(mayEnd) && Math.max(num(g.count) || 0, shown.length) === shown.length);
    paintEnd(li.querySelector('.g-end'), li, key, null, on && !g.protected && !shared && every && shown.some(mayEnd), `End ${g.name || g.key}`);
    const note = li.querySelector('.g-shared');
    const showNote = shared && on && !g.protected && shown.some(mayEnd);
    setText(note, showNote ? `These are separate programs that all run on ${g.name || g.key}. End them one by one.` : '');
    setHidden(note, !showNote);
    for (const c of li.querySelectorAll('.p-end')) {
      const p = shown.find((x) => x.pid === c._pid);
      paintEnd(c, li, key, c._pid, Boolean(on && mayEnd(p)), `End ${p && p.name ? p.name : 'process'} (process ${c._pid})`);
    }
  }

  // Readings wait for the outside list while a question is open, while the keyboard is on an End control and while the mouse rests on one.
  function onEndControls() {
    const a = document.activeElement;
    return Boolean(a && a.closest && a.closest('#groups .end-ctl'));
  }
  function outsideMustWait() {
    return Steady.readingWaits({ drag: false, pressed: app.pressed, hover: app.outHover, lastMove: app.outMove, focus: onEndControls() || app.endAsk !== null, since: app.outSince, now: Date.now() });
  }
  function flushOutside() {
    if (!app.outDeferred || outsideMustWait()) return;
    const v = app.outDeferred;
    renderOutside(v, true);
  }

  function updateGroup(maxCores, inRest, holdOrder) {
    return (li, g) => {
      const sum = li.querySelector('summary');
      setText(sum.querySelector('.label'), g.name || g.key);
      setTitle(sum.querySelector('.label'), g.name || g.key);
      const kind = sum.querySelector('.tag');
      setText(kind, KIND_NAMES[g.kind] || g.kind || '');
      setHidden(kind, !kind.textContent);
      const count = num(g.count);
      setText(sum.querySelector('.project'), count === null ? '' : plural(count, 'process', 'processes'));
      const why = sum.querySelector('.why-line');
      setText(why, g.protected ? `Protected: ${g.why || 'the queue app never ends these.'}` : '');
      setHidden(why, !g.protected);
      setText(sum.querySelector('.gcores'), fmtCores(g.cores));
      setText(sum.querySelector('.time'), fmtMem(g.memMb));
      const w = `${pct(num(g.cores) || 0, maxCores)}%`;
      const inner = sum.querySelector('.gbar > span');
      if (inner.style.width !== w) inner.style.width = w;
      let procs = sortedProcs(g);
      if (holdOrder && li._pidOrder) {
        const at = (p) => { const i = li._pidOrder.indexOf(p.pid); return i < 0 ? Infinity : i; };
        procs = procs.slice().sort((a, b) => (at(a) === at(b) ? 0 : at(a) < at(b) ? -1 : 1));
      }
      li._pidOrder = procs.map((p) => p.pid);
      const shown = procs.slice(0, MAX_PROCS);
      li._g = g;
      li._shown = shown;
      const ul = li.querySelector('.procs');
      syncList(ul, shown, (p) => p.pid, () => {
        const pli = el('li');
        const head = el('div', 'proc-head');
        head.append(el('span', 'pname'), el('span', 'ppid muted'), el('span', 'pcores'), el('span', 'pmem'), el('span', 'pstart muted'), el('span', 'pgone tag warn'));
        head.appendChild(el('span', 'pprot tag'));
        const pnote = el('div', 'pnote small');
        pnote.hidden = true;
        pli.append(head, pnote, el('div', 'by muted'), el('div', 'cmd'), makeEnd(li, 0));
        return pli;
      }, (pli, p) => {
        setText(pli.querySelector('.pname'), p.name || 'unnamed');
        setText(pli.querySelector('.ppid'), `process ${p.pid}`);
        setText(pli.querySelector('.pcores'), fmtCores(p.cores));
        setText(pli.querySelector('.pmem'), fmtMem(p.memMb));
        const age = p.startedAt ? Date.now() - p.startedAt : null;
        setText(pli.querySelector('.pstart'), p.startedAt ? `${age !== null && age >= 0 ? `running ${fmtDur(age)}, ` : ''}started ${fmtClock(p.startedAt, true)}` : '');
        setClass(pli.querySelector('.pstart'), age !== null && age > 86400000 ? 'pstart old' : 'pstart muted');
        const gone = pli.querySelector('.pgone');
        setText(gone, p.starterGone ? 'Left over: the program that started it has ended' : '');
        setHidden(gone, !p.starterGone);
        const note = app.endNotes && app.endNotes.get(p.pid);
        const pnote = pli.querySelector('.pnote');
        setText(pnote, note || '');
        setHidden(pnote, !note);
        const by = pli.querySelector('.by');
        setText(by, typeof p.startedBy === 'string' && p.startedBy ? `started by: ${p.startedBy}` : '');
        setHidden(by, !by.textContent);
        setText(pli.querySelector('.cmd'), p.cmd || '');
        setHidden(pli.querySelector('.cmd'), !p.cmd);
        pli.querySelector('.p-end')._pid = p.pid;
        const prot = pli.querySelector('.pprot');
        setText(prot, p.protected ? `Protected: ${p.why || 'never ended here.'}` : '');
        setHidden(prot, !p.protected);
      });
      paintGroupEnd(li);
      const msg = li.querySelector('.end-msg');
      const showMsg = Boolean(app.endMsg && app.endMsg.key === (g.key || g.name));
      setText(msg, showMsg ? app.endMsg.text : '');
      msg.dataset.ok = showMsg && app.endMsg.ok ? '1' : '0';
      msg.dataset.none = showMsg && app.endMsg.none ? '1' : '0';
      setHidden(msg, !showMsg);
      let more = ul.parentNode.querySelector('.more');
      if (procs.length > shown.length) {
        if (!more) { more = el('p', 'more'); ul.after(more); }
        setText(more, `and ${procs.length - shown.length} more`);
      } else if (more) more.remove();
    };
  }

  const SHOW_CORES = 0.1;
  const SHOW_MB = 200;
  const REST_KEY = '__rest__';

  const gKey = (g) => g.key || g.name;
  const ORDER_HELD = 'The order is held while a program is open.';
  const isBigGroup = (g) => (num(g.cores) || 0) >= SHOW_CORES || (num(g.memMb) || 0) >= SHOW_MB;
  function splitGroups(groups) {
    const big = groups.filter(isBigGroup);
    return { big, small: groups.filter((g) => !big.includes(g)) };
  }
  // The programs as the last reading placed them: numbers change in place, new ones go to the end, gone ones leave.
  function keepOrder(groups) {
    const left = new Map(groups.map((g) => [gKey(g), g]));
    const take = (keys) => keys.map((k) => { const g = left.get(k); left.delete(k); return g; }).filter(Boolean);
    const big = take(app.outOrder.big);
    const small = take(app.outOrder.small);
    for (const g of left.values()) (small.length || !isBigGroup(g) ? small : big).push(g);
    return { big, small };
  }
  // The first program row (or the folded rest) that is open, else null.
  function openGroup() {
    return Array.from(ui.groups.children).find((li) => { const d = li.querySelector('details'); return Boolean(d && d.open); }) || null;
  }
  function orderHeld() {
    return app.listHover || Array.from(ui.groups.querySelectorAll('details')).some((d) => d.open);
  }

  function updateJobResultRow(li, rs) {
    const msg = li.querySelector('.end-msg');
    setText(msg, rs.text);
    msg.dataset.ok = rs.ok ? '1' : '0';
    msg.dataset.plain = '1'; // no "Done:" in front: the line says what became of the job
    setHidden(msg, false);
  }
  function makeResultRow() {
    const li = el('li', 'row end-row');
    li.appendChild(makeEndMsg());
    return li;
  }
  function updateResultRow(li) {
    const msg = li.querySelector('.end-msg');
    const on = Boolean(app.endMsg);
    setText(msg, on ? app.endMsg.text : '');
    msg.dataset.ok = on && app.endMsg.ok ? '1' : '0';
    msg.dataset.none = on && app.endMsg.none ? '1' : '0';
    setHidden(msg, !on);
  }

  function makeRest() {
    const li = el('li', 'row rest');
    const d = el('details');
    const sum = el('summary', 'sum');
    const main = el('span', 'main');
    main.appendChild(el('span', 'name'));
    sum.appendChild(main);
    d.append(sum, el('ul', 'rows groups'));
    li.appendChild(d);
    return li;
  }

  function updateRest(li, small, holdOrder) {
    const cores = small.reduce((a, g) => a + (num(g.cores) || 0), 0);
    const mem = small.reduce((a, g) => a + (num(g.memMb) || 0), 0);
    const text = `${plural(small.length, 'more program', 'more programs')}, ${cores < 0.05 ? 'idle' : fmtCores(cores)}${cores < 0.05 ? ',' : ' and'} ${fmtMem(mem)} together`;
    setText(li.querySelector('summary .name'), text);
    const maxSmall = Math.max(0.01, ...small.map((g) => num(g.cores) || 0));
    syncList(li.querySelector('ul.groups'), small, (g) => g.key || g.name, makeGroup, updateGroup(maxSmall, true, holdOrder));
  }

  // A new reading waits while an End question is open or the mouse or keyboard is on an End control (see outsideMustWait).
  function renderOutside(view, force) {
    if (!force && app.haveOutside && outsideMustWait()) { // held: kept as it came; the ended programs are taken out once, when it is drawn
      if (app.outSince === null) app.outSince = Date.now();
      app.outDeferred = view;
      return;
    }
    app.outSince = null;
    app.outDeferred = null;
    drawOutside(withoutEnded(view));
  }

  function drawOutside(view) {
    app.haveOutside = app.haveOutside || view.ok !== false;
    if (view.ok === false) {
      setText(ui.outsideError, `${view.error || 'The outside load could not be read.'}${app.haveOutside ? ' Showing the last good reading.' : ''}`);
      setHidden(ui.outsideError, false);
      if (!app.haveOutside) setText(ui.outsideLine, 'Nothing could be read about what runs outside the queue.');
      return;
    }
    setHidden(ui.outsideError, true);
    app.lastOut = view;
    const c = view.cores || {};
    const total = num(c.total);
    const busy = num(c.busy);
    const short = num(c.short);
    const parts = [];
    if (busy !== null && total !== null) parts.push(`${round1(busy)} of ${total} cores are busy in total.`);
    const queued = num(c.queue);
    if (queued !== null && queued >= 0.05) parts.push(`${fmtCores(queued)} of that belong to the running queue jobs above.`);
    parts.push(short !== null && short >= 0.1
      ? `${fmtCores(short)} ${short === 1 ? 'is' : 'are'} used by processes too short-lived to list below.`
      : 'Nothing noticeable is used by processes too short-lived to list.');
    const span = num(view.spanMs);
    if (span) parts.push(`Measured over ${fmtDur(span)}.`);
    const groups = (Array.isArray(view.groups) ? view.groups : []).slice().sort((a, b) => (num(b.cores) || 0) - (num(a.cores) || 0) || (num(b.memMb) || 0) - (num(a.memMb) || 0));
    // A group is worth a row of its own at 0.1 core or 200 MB; the rest folds into one last row that opens to the list.
    // While a program is open or the mouse is over the list, the order and the folded rest stay as they were (see keepOrder).
    const holdOrder = app.outOrder !== null && orderHeld();
    const { big, small } = holdOrder ? keepOrder(groups) : splitGroups(groups);
    app.outOrder = { big: big.map(gKey), small: small.map(gKey) };
    const openNote = holdOrder && openGroup() !== null;
    if (openNote) parts.push(ORDER_HELD);
    setText(ui.outsideLine, parts.join(' '));
    // End is off: no End button anywhere, and the reason once, at the top of this list.
    const whyOff = app.controls.endEnabled === false && typeof app.controls.endWhy === 'string' ? app.controls.endWhy : '';
    setText(ui.endWhy, whyOff);
    setHidden(ui.endWhy, !whyOff);
    const maxCores = Math.max(0.01, ...groups.map((g) => num(g.cores) || 0));
    const items = small.length ? big.concat([{ key: REST_KEY, rest: small }]) : big.slice();
    // The result for a program that has gone gets a row of its own, where the program was, for 20 s.
    if (app.endMsg && !groups.some((g) => gKey(g) === app.endMsg.key)) {
      if (app.endMsg.goneAt === null) {
        app.endMsg.goneAt = Date.now();
        clearTimeout(app.endTimer);
        app.endTimer = setTimeout(clearEndMsg, END_GONE_MS);
      }
      items.splice(Math.min(app.endMsg.at, items.length), 0, { key: RESULT_KEY, result: true });
    }
    // A question about a group or process that is gone, or controls that went off, is no question any more.
    if (app.endAsk) {
      const ag = groups.find((g) => (g.key || g.name) === app.endAsk.key);
      if (!ag || !endOn() || (app.endAsk.pid !== null && !sortedProcs(ag).slice(0, MAX_PROCS).some((p) => p.pid === app.endAsk.pid && mayEnd(p)))) app.endAsk = null;
    }
    const upGroup = updateGroup(maxCores, false, holdOrder);
    // The open row stays where it is on screen when rows above it come or go.
    const anchor = holdOrder ? openGroup() : null;
    const top = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect().top : null;
    syncList(ui.groups, items, (g) => g.key || g.name, (g) => (g.result ? makeResultRow() : g.rest ? makeRest() : makeGroup()), (li, g) => (g.result ? updateResultRow(li) : g.rest ? updateRest(li, g.rest, holdOrder) : upGroup(li, g)), ui.outside.querySelector('summary'));
    if (top !== null && anchor.isConnected && window.scrollBy) {
      const moved = anchor.getBoundingClientRect().top - top;
      if (Math.abs(moved) >= 1) window.scrollBy(0, moved);
    }
    setText(ui.outsideCount, String(groups.length));
  }

  // ---------- start ----------

  function start() {
    app.key = readKey();
    if (window.matchMedia && window.matchMedia('(max-width: 700px)').matches) ui.outside.open = false;
    else ui.outside.open = true;
    ui.outside.addEventListener('toggle', () => {
      if (ui.outside.open) pollOutside();
      else clearTimeout(app.outsideTimer);
    });
    document.addEventListener('visibilitychange', () => {
      if (visible()) { pollQueue(); pollOutside(); } else { clearTimeout(app.queueTimer); clearTimeout(app.outsideTimer); }
    });
    document.addEventListener('pointerdown', pressStart, true);
    // After the click has been handled (the same task), not before it.
    for (const t of ['pointerup', 'pointercancel']) document.addEventListener(t, () => setTimeout(pressEnd, 0), true);
    // The mouse over an opened job's buttons holds the waiting list still; leaving them (or the window) lets the reading go.
    // Both lists hold the reading: a row that ends above would shift the list and the click would land in another row.
    for (const list of [ui.waiting, ui.running]) {
      list.addEventListener('mouseover', (e) => { if (e.target.closest && e.target.closest('.ctl')) { app.hover = true; app.lastMove = Date.now(); } });
      list.addEventListener('mousemove', (e) => { if (app.hover && e.target.closest && e.target.closest('.ctl')) app.lastMove = Date.now(); });
      list.addEventListener('mouseout', (e) => {
        const to = e.relatedTarget;
        if (to && to.closest && to.closest('.ctl')) return;
        if (app.hover) { app.hover = false; flushDeferred(); }
      });
      list.addEventListener('focusout', () => setTimeout(flushDeferred, 0));
    }
    // The same for the outside list: the mouse on an End button holds it until the mouse has rested there.
    ui.groups.addEventListener('mouseover', (e) => { if (e.target.closest && e.target.closest('.end-ctl')) { app.outHover = true; app.outMove = Date.now(); } });
    ui.groups.addEventListener('mousemove', (e) => { if (app.outHover && e.target.closest && e.target.closest('.end-ctl')) app.outMove = Date.now(); });
    ui.groups.addEventListener('mouseout', (e) => {
      const to = e.relatedTarget;
      if (!to || !ui.groups.contains(to)) app.listHover = false; // out of the list: the order may change again
      if (to && to.closest && to.closest('.end-ctl')) return;
      if (app.outHover) { app.outHover = false; flushOutside(); }
    });
    ui.groups.addEventListener('focusout', () => setTimeout(flushOutside, 0));
    // The order of the programs stays while the mouse is over the list (and while one is open).
    ui.groups.addEventListener('mouseover', () => { app.listHover = true; });
    ui.groups.addEventListener('mouseleave', () => { app.listHover = false; });
    if (ui.waitingHead.setAttribute) ui.waitingHead.setAttribute('tabindex', '-1'); // a heading can take the focus when its list has no row left
    if (ui.runningHead.setAttribute) ui.runningHead.setAttribute('tabindex', '-1');
    ui.waiting.addEventListener('dragover', dragOver);
    ui.waiting.addEventListener('drop', (e) => { if (app.drag) e.preventDefault(); });
    ui.stopBtn.addEventListener('click', () => globalAction('stop', { minutes: Number(ui.stopFor.value) || 60 }));
    ui.stripBtn.addEventListener('click', () => globalAction('unstop', {}));
    holdHere();
    pollQueue();
    if (ui.outside.open) pollOutside();
  }

  start();
})();
