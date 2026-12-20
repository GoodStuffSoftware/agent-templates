#!/usr/bin/env node
// The queue app: a live, read-only page of the resource queue, in its own window.
//
//   node queue-app.mjs [--no-open|--open] [--foreground]    (also: resource-queue.mjs app [--no-open])
//
// Default: starts a small local server in the background (detached, no console, no output) and opens the page
// as an app window (Edge or Chrome with --app=<url>, else the system's default browser). The command returns at
// once. The server ends by itself 10 s after the last window closes, or after 60 s if no window ever opened.
// --no-open: print the address (it carries the key) instead of opening a window. That is also the default when an agent session
// started the command; --open forces the window.
// --foreground: run the server in this terminal (tests, debugging); Ctrl-C ends it.
//
// The key. A random key is made by the background server and sent to this command over a pipe that only the two
// of them hold. It reaches the browser in the address (http://127.0.0.1:<port>/#k=<key>): the part after # is
// never sent to a server, but the address is on the browser's command line, which other processes of the same
// user can read (they can also read the ledger itself). It is never written to a file or a log, and the page
// moves it to sessionStorage and removes it from the address bar. Everything the server shows is read only:
// the ledger is read without sweeping, alerts or a lock; the busy cores the server measures itself are handed to the status as its sample (no extra sample, no process).
//
// Test seams (environment): QUEUE_APP_IDLE_MS, QUEUE_APP_START_MS shorten the two end timers.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cpus, platform as osPlatform } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const LIB = join(HERE, 'lib', 'queue-app');
const SELF = fileURLToPath(import.meta.url);

// ---------------------------------------------------------------- busy cores from our own cpu times

/** Busy cores between two calls: cpu times are read now and compared with the previous reading. null until known. */
export function createCpuMeter({ read = cpus, now = Date.now, minGapMs = 500 } = {}) {
  const snap = () => {
    let busy = 0; let total = 0;
    const list = read();
    for (const c of list) {
      const t = c.times ?? {};
      const all = (t.user ?? 0) + (t.nice ?? 0) + (t.sys ?? 0) + (t.idle ?? 0) + (t.irq ?? 0);
      total += all; busy += all - (t.idle ?? 0);
    }
    return { busy, total, cores: list.length, at: now() };
  };
  let prev = null; let last = null;
  try { prev = snap(); } catch { prev = null; }
  return {
    read() {
      let cur;
      try { cur = snap(); } catch { return last; }
      if (!prev) { prev = cur; return last; }
      if (cur.at - prev.at < minGapMs) return last; // a second window asking at once: same answer
      const dTotal = cur.total - prev.total;
      if (dTotal > 0 && cur.cores > 0) last = Math.round(((cur.busy - prev.busy) / dTotal) * cur.cores * 10) / 10;
      prev = cur;
      return last;
    },
  };
}

// ---------------------------------------------------------------- lazy modules

async function importLib(name) {
  const file = join(LIB, name);
  if (!existsSync(file)) throw new Error(`the queue app is missing ${name}`);
  return import(pathToFileURL(file).href);
}

// ---------------------------------------------------------------- opening a window

const WIN_BROWSERS = [
  ['PROGRAMFILES(X86)', 'Microsoft\\Edge\\Application\\msedge.exe'], ['PROGRAMFILES', 'Microsoft\\Edge\\Application\\msedge.exe'],
  ['PROGRAMFILES', 'Google\\Chrome\\Application\\chrome.exe'], ['PROGRAMFILES(X86)', 'Google\\Chrome\\Application\\chrome.exe'],
  ['LOCALAPPDATA', 'Google\\Chrome\\Application\\chrome.exe'],
];
const MAC_BROWSERS = [['Microsoft Edge', '/Applications/Microsoft Edge.app'], ['Google Chrome', '/Applications/Google Chrome.app']];
const LINUX_BROWSERS = ['microsoft-edge', 'microsoft-edge-stable', 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];

function onPath(name, env, exists) {
  for (const d of String(env.PATH ?? env.Path ?? '').split(delimiter)) {
    if (d && exists(join(d, name))) return join(d, name);
  }
  return null;
}

/** What to run to open `url`: { file, args, kind: 'app' | 'default' }. Pure (the seams say what exists). */
export function planOpen(url, { platform = osPlatform(), env = process.env, exists = existsSync } = {}) {
  if (platform === 'win32') {
    for (const [v, rel] of WIN_BROWSERS) {
      const base = env[v];
      if (base && exists(join(base, rel))) return { file: join(base, rel), args: [`--app=${url}`], kind: 'app' };
    }
    return { file: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url], kind: 'default' };
  }
  if (platform === 'darwin') {
    for (const [name, dir] of MAC_BROWSERS) {
      if (exists(dir)) return { file: 'open', args: ['-na', name, '--args', `--app=${url}`], kind: 'app' };
    }
    return { file: 'open', args: [url], kind: 'default' };
  }
  for (const b of LINUX_BROWSERS) {
    const found = onPath(b, env, exists);
    if (found) return { file: found, args: [`--app=${url}`], kind: 'app' };
  }
  return { file: 'xdg-open', args: [url], kind: 'default' };
}

/** Open the page. The browser is a window program (no console of its own), so it is not asked to hide: hiding would hide the window. */
export function openWindow(url, { spawnFn = spawn, ...plan } = {}) {
  const p = planOpen(url, plan);
  const child = spawnFn(p.file, p.args, { detached: true, stdio: 'ignore', windowsHide: p.kind === 'default' });
  child.on?.('error', () => { /* no such program: the address was printed or can be run again */ });
  child.unref?.();
  return p;
}

// ---------------------------------------------------------------- the server, wired

export const NEVER_OFF_SENTENCE = 'Ending programs is off, because your never-end list could not be read.';

/**
 * The operator's reap_never list for End, and whether it can be trusted. A missing option or an empty one is an empty list. Anything
 * that makes the list unsure is bad: an options file that exists but cannot be read or parsed (or whose reap_never has the wrong
 * type), a reap_never of the wrong type, an entry that is not text or a /regex/ that does not compile. reapSettings alone would hide
 * all of those (it falls back to defaults), and a missing entry would let a protected program be ended.
 * -> { never, ok }.
 */
export function readNeverList({ reapSettings, reap = null, settingsProblems = null, rawNever = null }) {
  const bad = { never: [], ok: false };
  try {
    if (!reap) {
      const problems = (settingsProblems ?? (() => []))();
      if (!Array.isArray(problems) || problems.some((p) => p?.key == null || p.key === 'reap_never')) return bad;
    }
    const spec = reap ? reap.never : (rawNever ?? (() => ''))();
    if (spec !== undefined && spec !== null && typeof spec !== 'string' && !Array.isArray(spec)) return bad;
    for (const raw of Array.isArray(spec) ? spec : String(spec ?? '').split(',')) {
      if (typeof raw !== 'string') return bad;
      const m = /^\/(.+)\/([a-z]*)$/.exec(raw.trim());
      if (m) new RegExp(m[1], m[2].includes('i') ? m[2] : `${m[2]}i`); // throws on a pattern that cannot be used
    }
    const never = reapSettings(reap ? { reap } : {}).never;
    return Array.isArray(never) ? { never, ok: true } : bad;
  } catch { return bad; }
}

/** Start the server with the real reader, view and outside sampler. Returns the server handle. */
export async function startWired({ env = process.env, startServer = null, startHelper = null, reap = null, settingsProblems = null, outsideSeams = {}, enderSeams = {} } = {}) {
  const [{ resourceStatus, resolveBudgetConfig, overloadThreshold, budgetDir, reapSettings }, serverMod] = await Promise.all([
    import('./ci-budget.mjs'),
    startServer ? Promise.resolve({ startQueueServer: startServer }) : importLib('server.mjs'),
  ]);
  const meter = createCpuMeter();
  // One cpu reading per queue reading, shared by the status (its reasons then say whether cores are the limit) and the view.
  // The status asks its `sampler` for it: no extra sample is taken and no process is started. Not known -> NaN -> no reading.
  let lastBusy = null;
  const readStatus = () => {
    lastBusy = meter.read();
    return resourceStatus({ sample: true, sampler: () => (lastBusy === null ? NaN : lastBusy), strays: false, sweep: false, alerts: false });
  };

  // view.mjs and outside.mjs are separate modules: a missing one is a clear message on the page, not a crash.
  let viewMod = null; let viewErr = null;
  try { viewMod = await importLib('view.mjs'); } catch (e) { viewErr = e; }
  // The queue's own load limit (overloadThreshold: fewer than `reserve` cores idle, or `loadPct` percent busy), from the same configuration it reads.
  const nCores = cpus().length;
  let loadLimit = null;
  try { loadLimit = overloadThreshold(resolveBudgetConfig(env, { cores: nCores })); } catch { loadLimit = null; }
  let latch = null;
  const buildView = (status) => {
    if (!viewMod?.buildQueueView) throw new Error(`the queue view is not available (${viewErr?.message ?? 'view.mjs has no buildQueueView'})`);
    latch ??= viewMod.createFullLatch?.() ?? null; // one for the server: a second window sees the same line
    return viewMod.buildQueueView({ status, busyCores: lastBusy, cores: nCores, now: Date.now(), loadLimit, latch });
  };

  // The operator's reap_never list: programs that are never ended. The sampler marks them protected, and End checks the list again.
  // When it cannot be read End is switched off below (the list is then only used to mark rows on the page).
  let problemsOf = settingsProblems; let rawNever = null;
  if (!reap) {
    try {
      const ctx = await import('../hooks/lib/context.mjs');
      problemsOf ??= ctx.settingsHomeProblems;
      rawNever = () => ctx.opt('reap_never', '');
    } catch { problemsOf = () => { throw new Error('the options reader is not available'); }; }
  }
  // Read again at every End request (neverNow), not only here: a list that becomes unreadable while the page is open switches End off.
  const neverNow = () => readNeverList({ reapSettings, reap, settingsProblems: problemsOf, rawNever });
  const { never, ok: neverOk } = neverNow();

  let outside = null;
  try {
    const mod = await importLib('outside.mjs');
    let helper = null;
    if (osPlatform() === 'win32') {
      try { helper = (startHelper ?? (await import('./lib/win-proc.mjs')).startHelper)({ env }) ?? null; } catch { helper = null; }
    }
    const sampler = mod.createOutsideSampler({ helper, now: Date.now, never, ...outsideSeams });
    outside = {
      sample: (o) => sampler.sample(o),
      close: () => { try { sampler.close(); } finally { try { helper?.close(); } catch { /* gone */ } } },
    };
  } catch (e) {
    const why = e.message;
    outside = { sample: async () => { throw new Error(`the outside reading is not available (${why})`); }, close() {} };
  }

  // Controls (stage 2): on from a normal terminal, off (view only, with the reason shown) when an agent session started the app,
  // unless CI_BUDGET_DIR points at a queue of its own. The actions module is loaded here, so a missing one only costs the controls.
  let actions = null; let controls = { enabled: false, why: 'The controls are not available in this install.' };
  try {
    const mod = await importLib('actions.mjs');
    const dir = budgetDir(env);
    controls = mod.controlMode(env, budgetDir({ ...env, CI_BUDGET_DIR: '' }), dir);
    if (controls.enabled && !neverOk) controls = { ...controls, end: { enabled: false, why: NEVER_OFF_SENTENCE, only: null } };
    if (controls.enabled) {
      const readFresh = () => resourceStatus({ sample: false, strays: false, sweep: false, alerts: false });
      // End (stage 3): a fresh outside reading, with the queue's own processes included so they show as protected.
      const ender = (await importLib('end.mjs')).createEnder({
        outsideView: async () => outside.sample({ leasePids: serverMod.leasePidsOf(await readFresh()), fresh: true }),
        only: controls.end?.only ?? null, onlyDir: controls.end?.onlyDir ?? null, never: () => neverNow(), neverOff: NEVER_OFF_SENTENCE, ...enderSeams,
      });
      actions = mod.createActions({ dir, readStatus: readFresh, ender, endOff: () => (controls.end?.enabled === false ? (controls.end.why || true) : (neverNow().ok ? '' : NEVER_OFF_SENTENCE)) });
    }
  } catch (e) { controls = { enabled: false, why: `The controls are not available (${e.message}).` }; }
  // The page's End switch follows the list too: asked at every reading, so it goes off as soon as the list cannot be read.
  if (controls.enabled && controls.end?.enabled !== false) {
    const base = controls;
    controls = { enabled: base.enabled, why: base.why, get end() { return neverNow().ok ? base.end : { enabled: false, why: NEVER_OFF_SENTENCE, only: null }; } };
  }

  const ms = (name) => { const n = Number(env[name]); return Number.isFinite(n) && n > 0 ? n : undefined; };
  return serverMod.startQueueServer({
    readStatus, buildView, outside, pageDir: join(LIB, 'page'), actions, controls, idleMs: ms('QUEUE_APP_IDLE_MS'), startMs: ms('QUEUE_APP_START_MS'),
  });
}

// ---------------------------------------------------------------- background start

/** Start the server in a background process; resolves with its address once it is listening. */
function startInBackground({ env, nodePath = process.execPath, timeoutMs = 20_000 }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(nodePath, [SELF, '--child'], { detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env });
    } catch (e) { reject(e); return; }
    let buf = ''; let done = false;
    const finish = (fn, v) => {
      if (done) return;
      done = true; clearTimeout(t);
      try { child.stdout.destroy(); } catch { /* gone */ }
      child.unref();
      fn(v);
    };
    const t = setTimeout(() => { try { child.kill(); } catch { /* gone */ } finish(reject, new Error('the queue app did not start in time')); }, timeoutMs);
    child.on('error', (e) => finish(reject, e));
    child.on('exit', (code) => finish(reject, new Error(`the queue app stopped while starting (exit ${code})`)));
    child.stdout.on('data', (d) => {
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      try {
        const msg = JSON.parse(buf.slice(0, nl));
        if (msg.error) finish(reject, new Error(msg.error));
        else finish(resolve, msg);
      } catch { finish(reject, new Error('the queue app gave an unreadable start message')); }
    });
  });
}

// ---------------------------------------------------------------- command

export async function run(argv, io = {}) {
  const env = io.env ?? process.env;
  const out = io.out ?? ((l) => process.stdout.write(`${l}\n`));
  const err = io.err ?? ((l) => process.stderr.write(`${l}\n`));
  const open = io.openWindow ?? openWindow;
  const flags = new Set(argv);
  for (const f of flags) {
    if (!['--no-open', '--open', '--foreground', '--child'].includes(f)) {
      err(`queue-app: unknown option "${f}"`);
      err('usage: queue-app.mjs [--no-open | --open] [--foreground]');
      return 2;
    }
  }

  // No window when an agent session started this (nobody is there to see it), unless --open; --no-open always wins.
  let noOpen = flags.has('--no-open'); let why = 'because of --no-open';
  if (!noOpen && !flags.has('--open') && !flags.has('--child')) {
    try { noOpen = (await importLib('actions.mjs')).startedByAgent(env); } catch { /* no actions module: open as before */ }
    if (noOpen) why = 'because an agent session started it; pass --open to force the window';
  }

  // The background server itself: report the address to the starter over stdout, then keep serving.
  if (flags.has('--child')) {
    try {
      const srv = await startWired({ env });
      process.stdout.write(`${JSON.stringify({ url: srv.url, pageUrl: srv.pageUrl, port: srv.port })}\n`);
      await srv.closed;
      return 0;
    } catch (e) {
      try { process.stdout.write(`${JSON.stringify({ error: `the queue app could not start: ${e.message}` })}\n`); } catch { /* starter gone */ }
      return 1;
    }
  }

  try {
    if (flags.has('--foreground')) {
      const srv = await (io.startWired ?? startWired)({ env });
      const stop = () => { srv.close(); };
      process.once('SIGINT', stop); process.once('SIGTERM', stop);
      if (noOpen) { out(`Queue app: ${srv.pageUrl}`); out(`No window opened, ${why}.`); }
      else { open(srv.pageUrl); out('Queue app: opened in a window (Ctrl-C ends it).'); }
      await srv.closed;
      process.off('SIGINT', stop); process.off('SIGTERM', stop);
      return 0;
    }
    const started = await (io.startInBackground ?? startInBackground)({ env });
    if (noOpen) { out(`Queue app: ${started.pageUrl}`); out(`No window opened, ${why}.`); }
    else { open(started.pageUrl); out('Queue app: opened in a window. It ends by itself after the window closes.'); }
    return 0;
  } catch (e) {
    err(`queue-app: ${e.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run(process.argv.slice(2));
}
