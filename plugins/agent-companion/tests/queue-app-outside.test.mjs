// scripts/lib/queue-app/outside.mjs: made-up snapshots only, so nothing here reads a real process
// (runs the same on Linux CI). The real helper is never started.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import {
  computeOutside, createOutsideSampler, maskCommand, programOf, isDatabaseServer, MAX_CMD_CHARS, createSessionLookup, sessionIdOfCommand,
  makeProjectFinder, createDriveKinds, parseDriveList,
} from '../scripts/lib/queue-app/outside.mjs';
import { noteNative } from '../scripts/lib/win-proc.mjs';

const T0 = 1_700_000_000_000; // a full date: 2023-11-14
const DAY = 24 * 3600_000;
const PREV_AT = T0 + 100_000;
const CUR_AT = T0 + 102_000;

const row = (pid, ppid, name, ct, extra = {}) => ({
  pid, ppid, name, exe: extra.exe ?? '', cmd: extra.cmd ?? name, creationTime: ct, memMb: extra.memMb ?? 10, cpuMs: extra.cpuMs ?? 0,
});
const cpuTimes = (n, t) => Array.from({ length: n }, () => ({ model: 'x', speed: 1, times: { ...t } }));
const advance = (t, d) => ({ user: t.user + d.user, nice: 0, sys: t.sys + d.sys, idle: t.idle + d.idle, irq: 0 });
const T_A = { user: 1000, nice: 0, sys: 500, idle: 8000, irq: 0 };

// Fake file system: repositories as folders holding .git (a folder), worktrees as folders whose .git is a file.
const fakeFs = (dirs = [], files = {}) => {
  const d = new Set(dirs.map((x) => x.replace(/\\/g, '/')));
  const f = new Map(Object.entries(files).map(([k, v]) => [k.replace(/\\/g, '/'), v]));
  return {
    exists: (p) => d.has(p.replace(/\\/g, '/')) || f.has(p.replace(/\\/g, '/')),
    isFile: (p) => f.has(p.replace(/\\/g, '/')),
    read: (p) => f.get(p.replace(/\\/g, '/')) ?? null,
  };
};
const FS = fakeFs(
  ['C:/work/shop-app/.git', 'C:/work/other-app/.git'],
  { 'C:/work/shop-app/.claude/worktrees/feature-x/.git': 'gitdir: C:/work/shop-app/.git/worktrees/feature-x\n' },
);
const common = { platform: 'win32', systemRoot: 'C:\\Windows', homeDir: 'C:/Users/dev', fsx: FS, now: () => T0 };

const view = (prevRows, curRows, extra = {}) => computeOutside({
  prevRows, curRows, spanMs: CUR_AT - PREV_AT, at: CUR_AT, prevAt: PREV_AT,
  cpuPrev: cpuTimes(4, T_A), cpuCur: cpuTimes(4, advance(T_A, { user: 600, sys: 200, idle: 1200 })), ...common, ...extra,
});
const group = (v, key) => v.groups.find((g) => g.key === key);
const procOf = (v, pid) => v.groups.flatMap((g) => g.procs).find((p) => p.pid === pid);

// ---------------------------------------------------------------- arithmetic

test('cores = cpu time between the snapshots / time between them; short = machine busy minus what is listed', () => {
  const prev = [row(300, 1, 'worker.exe', T0, { cpuMs: 5000 }), row(301, 1, 'other.exe', T0, { cpuMs: 100 })];
  const cur = [row(300, 1, 'worker.exe', T0, { cpuMs: 6000 }), row(301, 1, 'other.exe', T0, { cpuMs: 500 })];
  const v = view(prev, cur);
  assert.equal(v.ok, true);
  assert.equal(v.spanMs, 2000);
  assert.equal(procOf(v, 300).cores, 0.5);
  assert.equal(procOf(v, 301).cores, 0.2);
  assert.equal(v.cores.total, 4);
  assert.equal(v.cores.busy, 1.6); // 4 cpus, 40% busy
  assert.equal(v.cores.accounted, 0.7);
  assert.equal(v.cores.short, 0.9);
});

test('short never goes below 0 and busy is null when the cpu counters did not move', () => {
  const prev = [row(300, 1, 'worker.exe', T0, { cpuMs: 0 })];
  const cur = [row(300, 1, 'worker.exe', T0, { cpuMs: 20_000 })]; // 10 cores of listed work on a 4 core machine, clamped to 4
  const v = view(prev, cur);
  assert.equal(procOf(v, 300).cores, 4);
  assert.equal(v.cores.short, 0);
  const still = view(prev, cur, { cpuCur: cpuTimes(4, T_A) });
  assert.equal(still.cores.busy, null);
  assert.equal(still.cores.short, null);
});

test('pid reuse: a pid with a new start time is a new process, not the old one', () => {
  const prev = [
    row(500, 1, 'worker.exe', T0 + 1000, { cpuMs: 90_000 }),
    row(501, 1, 'older.exe', T0 + 1000, { cpuMs: 5000 }),
  ];
  const cur = [
    row(500, 1, 'worker.exe', PREV_AT + 1500, { cpuMs: 800 }), // started inside the window: all of its 800 ms count
    row(501, 1, 'older.exe', T0 + 2000, { cpuMs: 7000 }), // new start time, started before the window: cannot tell
  ];
  const v = view(prev, cur);
  assert.equal(procOf(v, 500).cores, 0.4);
  assert.equal(procOf(v, 501).cores, 0);
});

test('a cpu counter that went down never gives negative cores; a process with no start time counts 0', () => {
  const prev = [row(10, 1, 'a.exe', T0, { cpuMs: 5000 }), row(11, 1, 'b.exe', null, { cpuMs: 1 })];
  const cur = [row(10, 1, 'a.exe', T0, { cpuMs: 4000 }), row(11, 1, 'b.exe', null, { cpuMs: 9000 })];
  const v = view(prev, cur);
  assert.equal(procOf(v, 10).cores, 0);
  assert.equal(procOf(v, 11).cores, 0);
});

test('a process that ended between the snapshots is not listed, and its work shows up as short', () => {
  const prev = [row(300, 1, 'worker.exe', T0, { cpuMs: 0 }), row(400, 1, 'gone.exe', T0, { cpuMs: 0 })];
  const cur = [row(300, 1, 'worker.exe', T0, { cpuMs: 1000 })];
  const v = view(prev, cur);
  assert.equal(procOf(v, 400), undefined);
  assert.equal(v.cores.accounted, 0.5);
  assert.equal(v.cores.short, 1.1); // 1.6 busy - 0.5 listed
});

test('the idle process (pid 0) is not a user of the machine', () => {
  const v = view([row(0, 0, 'System Idle Process', T0, { cpuMs: 0 })], [row(0, 0, 'System Idle Process', T0, { cpuMs: 999_999 })]);
  assert.equal(v.groups.length, 0);
});

// ---------------------------------------------------------------- grouping

const MACHINE = () => {
  const sys = 'C:\\Windows\\System32\\';
  const claudeDir = 'C:\\Program Files\\WindowsApps\\Claude_1\\app\\';
  return [
    row(4, 0, 'System', T0, { memMb: 1 }),
    row(10, 4, 'explorer.exe', T0 + 1, { exe: 'C:\\Windows\\explorer.exe' }),
    row(600, 4, 'svchost.exe', T0 + 2, { exe: `${sys}svchost.exe` }),
    row(700, 4, 'MsMpEng.exe', T0 + 3, { exe: 'C:\\ProgramData\\Microsoft\\Windows Defender\\Platform\\4.18\\MsMpEng.exe' }),
    row(50, 10, 'Claude.exe', T0 + 10, { exe: `${claudeDir}Claude.exe` }),
    row(51, 50, 'claude.exe', T0 + 11, { cmd: 'claude.exe --resume session-one' }),
    row(52, 50, 'crashpad_handler.exe', T0 + 12, { exe: `${claudeDir}crashpad_handler.exe` }),
    row(60, 51, 'bash.exe', T0 + 20, { cmd: 'bash -c "cd C:/work/shop-app && npm test"' }),
    row(61, 60, 'node.exe', T0 + 21, { cmd: 'node server.js' }),
    row(62, 51, 'node.exe', T0 + 22, { cmd: 'node C:/work/shop-app/.claude/worktrees/feature-x/build.js' }),
    row(63, 51, 'python.exe', T0 + 23, { cmd: 'python tool.py' }),
    row(64, 51, 'postgres.exe', T0 + 24, { cmd: 'postgres -D C:/work/other-app/data' }),
    row(80, 51, 'node.exe', T0 + 30, { cmd: 'node resource-queue.mjs run' }),
    row(81, 80, 'cmd.exe', T0 + 31, { exe: `${sys}cmd.exe` }),
    row(82, 81, 'mysqld.exe', T0 + 32),
    row(200, 10, 'chrome.exe', T0 + 40, { exe: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', memMb: 300 }),
    row(201, 200, 'chrome.exe', T0 + 41, { exe: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', memMb: 200, cmd: 'chrome.exe --type=renderer' }),
    row(300, 10, 'shop_sync-agent.exe', T0 + 50, { exe: 'C:\\tools\\shop_sync-agent.exe' }),
    row(400, 600, 'mysqld.exe', T0 + 60, { exe: 'C:\\Program Files\\MySQL\\bin\\mysqld.exe', cmd: 'mysqld --console' }),
  ];
};

test('processes land in the right groups with plain names', () => {
  const rows = MACHINE();
  const v = view(rows, rows, { leasePids: [80, 9999] });
  const keys = v.groups.map((g) => g.key).sort();
  assert.deepEqual(keys, [
    'agents:other-app', 'agents:shop-app', 'agents:unknown', 'antivirus', 'app:google chrome', 'app:mysqld', 'app:shop sync agent',
    'claude', 'queue', 'system',
  ].sort());
  assert.equal(group(v, 'system').count, 3); // the kernel, the shell and a service: by name and by the system folder
  assert.deepEqual(group(v, 'system').procs.map((p) => p.pid).sort((a, b) => a - b), [4, 10, 600]);
  assert.equal(group(v, 'system').kind, 'system');
  assert.deepEqual(group(v, 'queue').procs.map((p) => p.pid).sort((a, b) => a - b), [80, 81, 82]);
  assert.deepEqual(group(v, 'claude').procs.map((p) => p.pid).sort((a, b) => a - b), [50, 51, 52]); // the crash handler counts to its app
  assert.equal(group(v, 'antivirus').count, 1);
  assert.equal(group(v, 'agents:shop-app').name, 'Agents: shop-app');
  assert.deepEqual(group(v, 'agents:shop-app').procs.map((p) => p.pid).sort((a, b) => a - b), [60, 61, 62]); // 61: from its parent; 62: a worktree counts to its repository
  assert.equal(group(v, 'agents:unknown').name, 'Agents, project not known');
  assert.deepEqual(group(v, 'agents:unknown').procs.map((p) => p.pid), [63]);
  assert.equal(group(v, 'app:google chrome').count, 2);
  assert.equal(group(v, 'app:google chrome').name, 'Google Chrome');
  assert.equal(group(v, 'app:google chrome').memMb, 500);
  assert.equal(group(v, 'app:shop sync agent').name, 'Shop Sync Agent');
  assert.equal(group(v, 'app:google chrome').kind, 'app');
  assert.equal(group(v, 'agents:shop-app').kind, 'agents');
});

test('groups are sorted by cores, then memory', () => {
  const prev = [row(101, 0, 'a.exe', T0, { cpuMs: 0, memMb: 5 }), row(102, 0, 'b.exe', T0, { cpuMs: 0, memMb: 900 }), row(103, 0, 'c.exe', T0, { cpuMs: 0, memMb: 50 })];
  const cur = [row(101, 0, 'a.exe', T0, { cpuMs: 2000, memMb: 5 }), row(102, 0, 'b.exe', T0, { cpuMs: 0, memMb: 900 }), row(103, 0, 'c.exe', T0, { cpuMs: 0, memMb: 50 })];
  assert.deepEqual(view(prev, cur).groups.map((g) => g.name), ['A', 'B', 'C']);
});

test('protected groups and processes say so, with a plain reason', () => {
  const rows = MACHINE();
  const v = view(rows, rows, { leasePids: [80] });
  for (const k of ['system', 'antivirus', 'claude', 'queue']) {
    const g = group(v, k);
    assert.equal(g.protected, true, k);
    assert.ok(g.why && g.why.length > 20, k);
    assert.ok(g.procs.every((p) => p.protected && p.why), k);
  }
  assert.match(group(v, 'antivirus').why, /unprotected/);
  assert.equal(group(v, 'app:google chrome').protected, false);
  assert.equal(group(v, 'app:google chrome').why, null);
  assert.ok(group(v, 'app:google chrome').procs.every((p) => p.protected === false && p.why === null));
});

test('a database server is protected wherever it was started', () => {
  const rows = MACHINE();
  const v = view(rows, rows, { leasePids: [80] });
  // started by an agent: its group is not protected, the process is
  const pg = procOf(v, 64);
  assert.equal(group(v, 'agents:other-app').kind, 'agents');
  assert.equal(group(v, 'agents:other-app').protected, true); // it is the only process in that group
  assert.equal(pg.protected, true);
  assert.match(pg.why, /database/i);
  // started as a service: the whole program group is protected
  assert.equal(group(v, 'app:mysqld').protected, true);
  assert.match(group(v, 'app:mysqld').why, /database/i);
  // under the queue: protected as part of the queue
  assert.equal(procOf(v, 82).protected, true);
  // beside ordinary agent commands in one project: only the database is protected
  const rows2 = [
    row(50, 0, 'claude.exe', T0), row(60, 50, 'node.exe', T0 + 1, { cmd: 'node C:/work/shop-app/a.js' }),
    row(61, 50, 'mongod.exe', T0 + 2, { cmd: 'mongod --dbpath C:/work/shop-app/db' }),
    row(62, 50, 'redis-server.exe', T0 + 3, { cmd: 'redis-server C:/work/shop-app/redis.conf' }),
  ];
  const w = view(rows2, rows2);
  const g = group(w, 'agents:shop-app');
  assert.equal(g.protected, false);
  assert.equal(g.protectedCount, 2);
  assert.equal(procOf(w, 60).protected, false);
  assert.equal(procOf(w, 61).protected, true);
  assert.equal(procOf(w, 62).protected, true);
  assert.equal(isDatabaseServer({ name: 'java.exe', exe: '', cmd: 'java -cp x org.elasticsearch.bootstrap.Elasticsearch' }), true);
  assert.equal(isDatabaseServer({ name: 'node.exe', exe: '', cmd: 'node app.js' }), false);
});

test('the queue app itself and what started it are protected', () => {
  const rows = MACHINE().concat(row(90, 60, 'node.exe', T0 + 70, { cmd: 'node queue-app.mjs' }));
  const v = view(rows, rows, { ownPids: [90] });
  assert.equal(procOf(v, 90).protected, true);
  assert.equal(procOf(v, 60).protected, true); // its parent
  assert.match(procOf(v, 90).why, /queue app/);
  assert.equal(procOf(v, 61).protected, false); // a sibling branch is not
});

test('the "never end" list from the rules is honoured', () => {
  const rows = [row(300, 1, 'keepme.exe', T0, { exe: 'C:\\tools\\keepme.exe' })];
  const never = [{ src: 'keepme', test: (r) => /keepme/.test(r.name) }];
  const v = view(rows, rows, { never });
  assert.equal(procOf(v, 300).protected, true);
  assert.match(procOf(v, 300).why, /keepme/);
});

test('programs: helpers count to the main program, the product name comes from a short list, else a tidy file name', () => {
  assert.deepEqual(programOf({ name: 'Code Helper (Renderer)', exe: '' }), { key: 'visual studio code', name: 'Visual Studio Code' });
  assert.deepEqual(programOf({ name: 'Code.exe', exe: 'C:\\Apps\\Code.exe' }), { key: 'visual studio code', name: 'Visual Studio Code' });
  assert.deepEqual(programOf({ name: 'steamwebhelper.exe', exe: '' }), { key: 'steam', name: 'Steam' });
  assert.equal(programOf({ name: 'shop_sync-agent.exe', exe: '' }).name, 'Shop Sync Agent');
  assert.equal(programOf({ name: 'ShopApp.exe', exe: 'C:\\x\\ShopApp.exe' }).name, 'Shop App');
  assert.equal(programOf({ name: 'Widget Helper (GPU)', exe: '' }).key, 'widget');
  assert.equal(programOf({ name: '', exe: '' }).name, 'Unknown program');
});

test('a helper in its parent program folder counts to that program even under another name', () => {
  const dir = 'C:\\Apps\\Widget\\';
  const rows = [
    row(10, 1, 'widget.exe', T0, { exe: `${dir}widget.exe` }),
    row(11, 10, 'updater-service.exe', T0 + 1, { exe: `${dir}updater-service.exe` }),
    row(12, 10, 'elsewhere.exe', T0 + 2, { exe: 'C:\\Other\\elsewhere.exe' }),
  ];
  const v = view(rows, rows);
  assert.equal(group(v, 'app:widget').count, 2);
  assert.equal(group(v, 'app:elsewhere').count, 1);
});

test('an unreadable command line is still listed, by name and path', () => {
  const rows = [row(10, 1, 'locked.exe', T0, { exe: 'C:\\Apps\\locked.exe', cmd: '' })];
  const v = view(rows, rows);
  const p = procOf(v, 10);
  assert.equal(p.cmd, '');
  assert.equal(p.cmdKnown, false);
  assert.equal(group(v, 'app:locked').name, 'Locked');
});

test('secrets in a command line never reach the view', () => {
  const secret = 'hunter2hunter2';
  const rows = [row(10, 1, 'tool.exe', T0, { cmd: `tool.exe --password ${secret} --port 80` })];
  const v = view(rows, rows);
  const p = procOf(v, 10);
  assert.ok(!p.cmd.includes(secret));
  assert.match(p.cmd, /--port 80/);
});

test('a group shows at most 100 processes and says how many it hid', () => {
  const rows = Array.from({ length: 130 }, (_, i) => row(1000 + i, 1, 'tab.exe', T0 + i, { exe: 'C:\\Apps\\tab.exe' }));
  const g = group(view(rows, rows), 'app:tab');
  assert.equal(g.count, 130);
  assert.equal(g.procs.length, 100);
  assert.equal(g.hidden, 30);
});

// ---------------------------------------------------------------- the starter

test('a shell tool whose starter is gone still counts as an agent leftover; other orphans stay with their program', () => {
  const rows = [
    row(10, 999, 'find.exe', T0, { exe: 'C:\\Program Files\\Git\\usr\\bin\\find.exe', cmd: 'find / -name x' }),
    row(11, 998, 'notepad.exe', T0, { exe: 'C:\\Apps\\notepad.exe' }),
  ];
  const v = view(rows, rows);
  assert.equal(procOf(v, 10).starterGone, null); // Git Bash: its Windows parent always ends, so it is not known
  assert.equal(group(v, 'agents:unknown').procs[0].pid, 10);
  assert.equal(group(v, 'app:notepad').count, 1);
});

test('starterGone: the parent is gone, or its pid now belongs to a process that started later', () => {
  const rows = [
    row(10, 1, 'live-parent.exe', T0 + 5),
    row(11, 10, 'child.exe', T0 + 6), // parent running
    row(12, 77, 'orphan.exe', T0 + 7), // no process 77 any more
    row(20, 1, 'reused-parent.exe', T0 + 5 + DAY), // the pid 20 of today ...
    row(21, 20, 'old-child.exe', T0 + 6), // ... started a day before it: same clock time, other date
    row(30, 0, 'top.exe', T0),
  ];
  const v = view(rows, rows);
  assert.equal(procOf(v, 11).starterGone, false);
  assert.equal(procOf(v, 12).starterGone, true);
  assert.equal(procOf(v, 21).starterGone, true);
  assert.equal(procOf(v, 30).starterGone, false);
  // compared as full dates: the same time of day on another date is not "earlier by minutes"
  const sameClock = [row(40, 1, 'p.exe', T0 + DAY + 1000), row(41, 40, 'c.exe', T0 + 1000)];
  assert.equal(procOf(view(sameClock, sameClock), 41).starterGone, true);
});

// ---------------------------------------------------------------- masking

const GH = ['ghp', 'x'.repeat(36)].join('_');
const SK = `sk-${'q'.repeat(30)}`;

test('maskCommand: tokens, keys, passwords and credentials are masked', () => {
  const cases = [
    ['node app.js --password hunter2 --port 80', 'hunter2', '--port 80'],
    ['tool --api-key=qwerty789', 'qwerty789'],
    ['tool -Password "two words" -Name x', 'two words', '-Name x'],
    ['API_TOKEN=zorp-pw9 node x.js', 'zorp-pw9', 'node x.js'],
    ['curl https://user:pw123@example.com/path', 'pw123', 'example.com/path'],
    ['curl "https://example.com/x?token=abc123&page=2"', 'abc123', 'page=2'],
    ['curl -H "Authorization: Bearer abcdefghijklmnop" https://example.com', 'abcdefghijklmnop', 'https://example.com'],
    ['tool --json {"apiKey":"zzzz1234","name":"keep"}', 'zzzz1234', '"name":"keep"'],
    ['tool --json {\\"clientSecret\\":\\"zzzz9999\\"}', 'zzzz9999'],
    [`git push https://${GH}@host.example/o/r`, GH],
    [`tool ${GH}`, GH],
    [`tool ${SK}`, SK],
    [`tool --auth ${'Zq9'.repeat(14)}`, 'Zq9Zq9Zq9Zq9'],
    [`tool ${'k1W2'.repeat(10)}`, 'k1W2k1W2k1W2k1W2'], // a long blob of letters and digits
    ['tool --secret "abc def', 'abc def'], // an unterminated quote hides the rest
    ['mysql -u root -pSecretPw db', 'SecretPw', '-u root'],
    ['sshpass -p topsecretpw ssh host', 'topsecretpw', 'ssh host'],
    ['tool /password:letmein /v', 'letmein'],
    ['tool -Dspring.datasource.password=dbpw1 -Dother=ok', 'dbpw1', '-Dother=ok'],
  ];
  for (const [input, secret, kept] of cases) {
    const out = maskCommand(input);
    assert.ok(!out.includes(secret), `${input} -> ${out}`);
    assert.match(out, /\*\*\*/, input);
    if (kept) assert.ok(out.includes(kept), `${input} -> ${out}`);
  }
});

test('maskCommand: ordinary command lines are left alone', () => {
  const plain = [
    'node C:\\work\\shop-app\\server.js --port 3000 --keyboard-layout us',
    'git log --oneline -n 5',
    'python -m http.server 8000 --bind 127.0.0.1',
    'node --max-old-space-size=4096 build.js --monkey-patch',
    'tool --name shop-app-with-a-very-long-descriptive-name-but-no-digits-at-all',
    'tool C:\\Users\\dev\\some\\deep\\path\\with\\a\\very\\long\\folder\\name\\and1digit\\file.txt',
  ];
  for (const c of plain) assert.equal(maskCommand(c), c);
});

test('maskCommand: cut to 300 characters after masking, a secret cannot slip through the cut', () => {
  const long = `${'word '.repeat(400)}--token ${'S9'.repeat(30)}`;
  const out = maskCommand(long);
  assert.equal(out.length, MAX_CMD_CHARS);
  assert.ok(out.endsWith('\u2026'));
  const edge = `${'x'.repeat(285)} --token ${'S9'.repeat(30)}`;
  const o2 = maskCommand(edge);
  assert.ok(o2.length <= MAX_CMD_CHARS);
  assert.ok(!o2.includes('S9S9'));
  assert.equal(maskCommand(''), '');
  assert.equal(maskCommand(null), '');
  assert.equal(maskCommand('short'), 'short');
});

// ---------------------------------------------------------------- the sampler

// A clock and a reader we steer: every read takes 20 ms, sleep moves the clock.
const rig = (extra = {}) => {
  const c = { t: T0, reads: 0, sleeps: [], frames: [], cpuCalls: 0 };
  const rows = (cpuMs) => [row(300, 1, 'worker.exe', T0, { cpuMs }), row(4, 0, 'System', T0)];
  const cpus = () => { c.cpuCalls += 1; return cpuTimes(4, advance(T_A, { user: 300 * c.cpuCalls, sys: 100 * c.cpuCalls, idle: 600 * c.cpuCalls })); };
  const snapshot = async () => { c.reads += 1; c.t += 20; return c.frames.length ? c.frames.shift() : rows(c.reads * 500); };
  const sampler = createOutsideSampler({
    now: () => c.t, snapshot, cpus, sleep: async (ms) => { c.sleeps.push(ms); c.t += ms; }, exitHook: false, ...common, now: () => c.t, ...extra,
  });
  return { c, sampler, rows };
};

test('the first reading takes two snapshots about a second apart, the next ones take one', async () => {
  const { c, sampler } = rig();
  const v1 = await sampler.sample({ leasePids: [] });
  assert.equal(v1.ok, true);
  assert.equal(c.reads, 2);
  assert.deepEqual(c.sleeps, [1000]);
  assert.equal(v1.spanMs, 1020);
  assert.ok(v1.readMs >= 1000);
  assert.equal(procOf(v1, 300).cores, round(500 / 1020));
  c.t += 5000;
  const v2 = await sampler.sample({ leasePids: [] });
  assert.equal(v2.ok, true);
  assert.equal(c.reads, 3); // one more snapshot only
  assert.equal(c.sleeps.length, 1);
  assert.equal(v2.spanMs, 5020);
  assert.equal(procOf(v2, 300).cores, round(500 / 5020));
  sampler.close();
});
const round = (x) => Math.round(x * 1000) / 1000;

test('two calls at once share one reading, and a call right after one gets the same view', async () => {
  const { c, sampler } = rig();
  const [a, b] = await Promise.all([sampler.sample(), sampler.sample()]);
  assert.equal(a, b);
  assert.equal(c.reads, 2);
  c.t += 100; // too soon after the last one to mean anything
  const again = await sampler.sample();
  assert.equal(again, a);
  assert.equal(c.reads, 2);
});

test('lease pids are applied at each reading', async () => {
  const { c, sampler } = rig();
  c.frames.push([row(300, 1, 'worker.exe', T0, { cpuMs: 0 })], [row(300, 1, 'worker.exe', T0, { cpuMs: 100 })]);
  const v = await sampler.sample({ leasePids: [300] });
  assert.ok(group(v, 'queue'));
  assert.equal(group(v, 'queue').procs[0].pid, 300);
});

test('a snapshot that fails gives ok:false with a plain error, and the next call tries again', async () => {
  const { c, sampler, rows } = rig();
  c.frames.push(null); // the very first read fails
  const bad = await sampler.sample();
  assert.equal(bad.ok, false);
  assert.match(bad.error, /could not be read/);
  assert.deepEqual(bad.groups, []);
  assert.equal(bad.cores.short, null);
  const ok = await sampler.sample();
  assert.equal(ok.ok, true); // it starts over: two reads
  assert.equal(c.sleeps.length, 1);
  // a failure on a later read keeps the baseline: the next call needs one snapshot only
  c.t += 3000;
  c.frames.push(null);
  const bad2 = await sampler.sample();
  assert.equal(bad2.ok, false);
  const before = c.reads;
  c.t += 100;
  c.frames.push(rows(99_999));
  const ok2 = await sampler.sample();
  assert.equal(ok2.ok, true);
  assert.equal(c.reads - before, 1);
});

test('a helper that fails or cannot start: ok:false with a plain error, then it is tried again', async () => {
  const clock = { t: T0 };
  const answers = [null, [row(300, 1, 'w.exe', T0, { cpuMs: 0 })], [row(300, 1, 'w.exe', T0, { cpuMs: 1000 })]];
  const made = [];
  const mk = () => { const h = { dead: false, pid: 4242, closed: 0, snap: async () => { clock.t += 10; return answers.shift(); }, close() { this.closed += 1; } }; made.push(h); return h; };
  const s = createOutsideSampler({ ...common, platform: 'win32', now: () => clock.t, startHelper: () => (made.length === 0 && !s.__skip ? null : mk()), cpus: () => cpuTimes(2, T_A), sleep: async (ms) => { clock.t += ms; }, exitHook: false });
  const none = await s.sample();
  assert.equal(none.ok, false);
  assert.match(none.error, /process reader could not be started/);
  made.length = 0; s.__skip = true; // the helper can start now
  const first = await s.sample(); // the helper answers null once
  assert.equal(first.ok, false);
  assert.match(first.error, /did not answer/);
  const third = await s.sample();
  assert.equal(third.ok, true);
  assert.equal(procOf(third, 300).cores, round(1000 / 1010));
  assert.equal(made.length, 1); // one helper kept, not one per call
  s.close();
  assert.equal(made[0].closed, 1);
});

test('a helper that reports itself dead is replaced on the next call', async () => {
  const clock = { t: T0 };
  const helpers = [];
  const mk = (dead) => { const h = { dead, pid: 7, closed: 0, snap: async () => { clock.t += 10; return h.dead ? null : [row(300, 1, 'w.exe', T0, { cpuMs: 0 })]; }, close() { this.closed += 1; } }; helpers.push(h); return h; };
  let starts = 0;
  const s = createOutsideSampler({ ...common, platform: 'win32', helper: mk(true), now: () => clock.t, startHelper: () => { starts += 1; return mk(false); }, cpus: () => cpuTimes(2, T_A), sleep: async (ms) => { clock.t += ms; }, exitHook: false });
  const v = await s.sample();
  assert.equal(v.ok, true); // the dead one was closed and a fresh one started
  assert.equal(starts, 1);
  assert.equal(helpers[0].closed, 1);
  s.close();
  assert.equal(helpers[1].closed, 1);
});

test('a clock that jumps back starts the comparison over instead of giving a negative span', async () => {
  const { c, sampler } = rig();
  await sampler.sample();
  c.t -= 60_000; // the clock was set back
  const v = await sampler.sample();
  assert.equal(v.ok, true);
  assert.ok(v.spanMs > 0);
  assert.equal(c.sleeps.length, 2); // took a fresh pair
  // a jump back during the reading itself is an ok:false, not a wrong number
  const r2 = rig();
  const wild = createOutsideSampler({ now: () => r2.c.t, snapshot: async () => { r2.c.t += 20; return r2.rows(0); }, cpus: () => cpuTimes(2, T_A), sleep: async () => { r2.c.t -= 5000; }, exitHook: false, ...common, now: () => r2.c.t });
  const bad = await wild.sample();
  assert.equal(bad.ok, false);
  assert.match(bad.error, /clock/);
});

test('a reading that is too old to mean "now" is taken again from two snapshots', async () => {
  const { c, sampler } = rig();
  await sampler.sample();
  c.t += 10 * 60_000;
  const v = await sampler.sample();
  assert.equal(v.ok, true);
  assert.ok(v.spanMs < 2000);
  assert.equal(c.sleeps.length, 2);
});

test('close() ends the helper once, drops the exit hook, and later readings say so', async () => {
  const h = { dead: false, pid: 9, closed: 0, snap: async () => [], close() { this.closed += 1; } };
  const before = process.listenerCount('exit');
  const s = createOutsideSampler({ ...common, platform: 'win32', helper: h, cpus: () => cpuTimes(2, T_A), sleep: async () => {} });
  assert.equal(process.listenerCount('exit'), before + 1);
  s.close();
  s.close();
  assert.equal(h.closed, 1);
  assert.equal(process.listenerCount('exit'), before);
  const v = await s.sample();
  assert.equal(v.ok, false);
});

test('the helper also ends when the server process ends', () => {
  const h = { dead: false, pid: 9, closed: 0, snap: async () => [], close() { this.closed += 1; } };
  const before = process.listeners('exit');
  const s = createOutsideSampler({ ...common, platform: 'win32', helper: h, cpus: () => cpuTimes(2, T_A), sleep: async () => {} });
  const hook = process.listeners('exit').find((f) => !before.includes(f));
  assert.ok(hook, 'an exit hook is registered');
  hook(); // what the process would run on its way out
  assert.equal(h.closed, 1);
  s.close();
  assert.equal(h.closed, 1);
});

test('without a native helper on Windows the reading says so instead of falling back to PowerShell', async () => {
  const s = createOutsideSampler({ ...common, platform: 'win32', startHelper: () => null, cpus: () => cpuTimes(2, T_A), exitHook: false });
  const v = await s.sample();
  assert.equal(v.ok, false);
  assert.match(v.error, /could not be started/);
});

// ---------------------------------------------------------------- stage 1 join: memory, queue runners, Git Bash, names

test('memory outside the queue is the working set, not the larger reserved figure', () => {
  const rows = [row(700, 1, 'worker.exe', T0, { memMb: 900 }), row(701, 1, 'worker.exe', T0 + 1, { memMb: 800 })];
  rows[0].wsMb = 300; rows[1].wsMb = 200;
  const v = view(rows, rows);
  const g = group(v, 'app:worker');
  assert.equal(g.memMb, 500);
  assert.equal(procOf(v, 700).memMb, 300);
  const noWs = [row(702, 1, 'plain.exe', T0, { memMb: 120 })]; // no working set figure (other systems): memMb stands
  assert.equal(group(view(noWs, noWs), 'app:plain').memMb, 120);
});

const HELPER = `ac-proc-${'ab12'.repeat(3)}`;
test('a waiting resource-queue runner and the ac-proc helper belong to the queue group, with no lease on their pids', () => {
  const rows = [
    row(50, 0, 'claude.exe', T0),
    row(800, 50, 'node.exe', T0 + 1, { exe: 'C:/Program Files/nodejs/node.exe', cmd: 'node C:/p/scripts/resource-queue.mjs run --resource box:1 -- node --test' }),
    row(801, 1, `${HELPER}.exe`, T0 + 2, { exe: `C:/state/cache/${HELPER}.exe`, cmd: `${HELPER}.exe` }),
    row(802, 50, 'node.exe', T0 + 3, { exe: 'C:/Program Files/nodejs/node.exe', cmd: 'node C:/work/shop-app/not-resource-queue.mjs' }),
  ];
  const v = view(rows, rows, { leasePids: [] });
  const q = group(v, 'queue');
  assert.deepEqual(q.procs.map((p) => p.pid).sort(), [800, 801]);
  assert.equal(procOf(v, 800).protected, true);
  assert.equal(group(v, 'agents:shop-app').procs.some((p) => p.pid === 802), true);
});

test('starterGone is not known (null) for Git Bash programs, and still true or false for others', () => {
  const bash = 'C:/Program Files/Git/usr/bin/bash.exe';
  const rows = [
    row(50, 0, 'claude.exe', T0),
    row(810, 9999, 'bash.exe', T0 + 5, { exe: bash, cmd: 'bash -c "find C:/work/shop-app"' }), // parent not running
    row(811, 9999, 'worker.exe', T0 + 6, { exe: 'C:/Apps/worker.exe' }),
    row(812, 50, 'worker2.exe', T0 + 7, { exe: 'C:/Apps/worker2.exe' }),
  ];
  const v = view(rows, rows);
  assert.equal(procOf(v, 810).starterGone, null);
  assert.equal(procOf(v, 811).starterGone, true);
  assert.equal(procOf(v, 812).starterGone, false);
  assert.equal(group(v, 'agents:shop-app')?.procs.some((p) => p.pid === 810), true); // still listed with the agents
});

test('names a person knows: build endings dropped, run-together words split, Stream Deck add-ons grouped', () => {
  assert.equal(programOf({ exe: 'C:/g/HarborQuest-Win64-Shipping.exe' }).name, 'Harbor Quest');
  assert.equal(programOf({ exe: 'C:/g/some_game-Win64-Shipping.exe' }).name, 'Some Game');
  assert.equal(programOf({ exe: 'C:/g/Tool_Win32_Shipping.exe' }).name, 'Tool');
  assert.equal(programOf({ exe: 'C:/x/McAfee.exe' }).name, 'McAfee'); // short parts: left whole
  assert.equal(programOf({ exe: 'C:/x/OneDrive.exe' }).name, 'OneDrive');
  const rows = [
    row(900, 1, 'StreamDeck.exe', T0, { exe: 'C:/Program Files/Elgato/StreamDeck/StreamDeck.exe' }),
    row(901, 900, 'com.vendor.plugin.exe', T0 + 1, { exe: 'C:/Users/dev/AppData/Roaming/Elgato/Plugins/com.vendor.plugin.exe' }),
    row(902, 901, 'helper.exe', T0 + 2, { exe: 'C:/Other/helper.exe' }),
  ];
  const v = view(rows, rows);
  const g = group(v, 'app:stream deck');
  assert.equal(g.name, 'Stream Deck');
  assert.deepEqual(g.procs.map((p) => p.pid).sort(), [900, 901, 902]);
});

// ---------------------------------------------------------------- who started a process

const SID = '11111111-2222-4333-8444-555555555555';
const SID2 = '66666666-7777-4888-9999-000000000000';

test('sessionIdOfCommand reads --resume=<id> and --session-id <id>, and nothing else', () => {
  assert.equal(sessionIdOfCommand(`claude.exe --resume=${SID} --x`), SID);
  assert.equal(sessionIdOfCommand(`claude.exe --session-id ${SID.toUpperCase()}`), SID);
  assert.equal(sessionIdOfCommand(`claude.exe --session-id "${SID}"`), SID);
  assert.equal(sessionIdOfCommand('claude.exe --resume session-one'), null);
  assert.equal(sessionIdOfCommand(`node ${SID}`), null);
  assert.equal(sessionIdOfCommand(null), null);
});

// A fake projects folder: transcripts by path, with a counter of every directory listing and file read.
const fakeSessionFs = (files) => {
  const calls = { dirs: 0, exists: 0, chunk: 0 };
  return {
    calls,
    files,
    dirs: () => { calls.dirs += 1; return [...new Set(Object.keys(files).map((p) => p.split('/')[1]))]; },
    exists: (p) => { calls.exists += 1; return Object.hasOwn(files, p.replace(/^.*?\/projects\//, '/')); },
    chunk: (p, from) => { calls.chunk += 1; const t = files[p.replace(/^.*?\/projects\//, '/')] ?? ''; return from < 0 ? t.slice(-65536) : t.slice(0, 32768); },
  };
};
const transcript = (cwd, titles) => `${JSON.stringify({ type: 'user', cwd, message: 'hello' })}\n${titles.map((t) => JSON.stringify({ type: 'custom-title', customTitle: t })).join('\n')}\n`;

test('the session lookup finds the transcript once, takes the last title, and re-reads the title at most once a minute', () => {
  let t = T0;
  const sfs = fakeSessionFs({ [`/folder-a/${SID}.jsonl`]: transcript('C:/work/shop-app', ['First name', 'Second name']) });
  const look = createSessionLookup({ claudeHome: 'C:/claude-data', now: () => t, sfs });
  const a = look.get(SID, (cwd) => (cwd === 'C:/work/shop-app' ? 'shop-app' : null));
  assert.deepEqual(a, { title: 'Second name', cwd: 'C:/work/shop-app', project: 'shop-app' });
  const afterFirst = { ...sfs.calls };
  for (let i = 0; i < 20; i += 1) { t += 2000; look.get(SID); } // 40 s of readings
  assert.deepEqual(sfs.calls, afterFirst, 'no listing and no read inside a minute');
  sfs.files[`/folder-a/${SID}.jsonl`] += `${JSON.stringify({ type: 'custom-title', customTitle: 'Third name' })}\n`;
  t += 30_000; // past a minute since the read
  assert.equal(look.get(SID).title, 'Third name');
  assert.equal(sfs.calls.dirs, afterFirst.dirs, 'the folder is not listed again for a known session');
  assert.equal(sfs.calls.chunk, afterFirst.chunk + 1, 'one tail read');
});

test('a session with no transcript yet is looked for again only after a minute', () => {
  let t = T0;
  const sfs = fakeSessionFs({});
  const look = createSessionLookup({ claudeHome: 'C:/claude-data', now: () => t, sfs });
  assert.equal(look.get(SID), null);
  const n = sfs.calls.dirs;
  t += 30_000; assert.equal(look.get(SID), null);
  assert.equal(sfs.calls.dirs, n);
  sfs.files[`/folder-b/${SID}.jsonl`] = transcript('C:/work/other-app', ['Late']);
  t += 31_000;
  assert.equal(look.get(SID).title, 'Late');
});

test('startedBy and the project come from the Claude session process above, and a broken chain says nothing', () => {
  const sfs = fakeSessionFs({ [`/f/${SID}.jsonl`]: transcript('C:/work/other-app', ['Shop agent']) });
  const sessions = createSessionLookup({ claudeHome: 'C:/claude-data', now: () => T0, sfs });
  const sys = 'C:\\Windows\\System32\\';
  const claudeDir = 'C:\\Program Files\\WindowsApps\\Claude_1\\app\\';
  const rows = [
    row(4, 0, 'System', T0, { memMb: 1 }),
    row(10, 4, 'explorer.exe', T0 + 1, { exe: 'C:\\Windows\\explorer.exe' }),
    row(50, 10, 'Claude.exe', T0 + 10, { exe: `${claudeDir}Claude.exe` }),
    row(51, 50, 'claude.exe', T0 + 11, { cmd: `claude.exe --resume=${SID}` }),
    row(60, 51, 'cmd.exe', T0 + 20, { exe: `${sys}cmd.exe`, cmd: 'cmd /c tool' }),
    row(61, 60, 'node.exe', T0 + 21, { cmd: 'node tool.js' }), // no path in its command: the project comes from the session
    row(70, 9999, 'node.exe', T0 + 30, { cmd: 'node lonely.js' }), // parent gone: chain broken
  ];
  const v = view([], rows, { sessions });
  assert.equal(procOf(v, 61).startedBy, 'Shop agent');
  assert.equal(procOf(v, 60).startedBy, 'Shop agent');
  assert.equal(procOf(v, 70).startedBy, null);
  assert.equal(procOf(v, 10).startedBy, null);
  assert.ok(group(v, 'agents:other-app'), 'the session folder names the project when the process does not');
  assert.ok(procOf(v, 61), 'listed');
  // without a lookup nothing is said and nothing is read
  assert.equal(procOf(view([], rows), 61).startedBy, null);
});

test('a group of a shared runtime (Node.js, Chrome is not one) is marked shared; the unknown agents group too; ordinary programs are not', () => {
  const rows = [...MACHINE(), row(900, 10, 'node.exe', T0 + 70, { exe: 'C:\\Program Files\\nodejs\\node.exe', cmd: 'node C:/somewhere/a.js' }),
    row(901, 10, 'node.exe', T0 + 71, { exe: 'C:\\Program Files\\nodejs\\node.exe', cmd: 'node C:/elsewhere/b.js' })];
  const v = view(rows, rows);
  assert.equal(group(v, 'app:node.js')?.shared, true);
  assert.equal(group(v, 'agents:unknown').shared, true);
  assert.equal(group(v, 'app:google chrome').shared, undefined);
  assert.equal(group(v, 'app:shop sync agent').shared, undefined);
  assert.equal(group(v, 'agents:shop-app').shared, undefined);
});

// ---------------------------------------------------------------- the project lookup keeps its answers

const countingFs = () => {
  const calls = { n: 0 };
  const inner = fakeFs(['C:/work/shop-app/.git']);
  return { calls, fsx: { exists: (p) => { calls.n += 1; return inner.exists(p); }, isFile: (p) => inner.isFile(p), read: (p) => inner.read(p) } };
};

test('project lookup: answers survive from one reading to the next, 600 agent processes ask the disk for next to nothing', async () => {
  const { calls, fsx } = countingFs();
  const c = { t: T0 };
  const claude = row(900, 1, 'claude.exe', T0, { cmd: 'claude.exe --resume session-one' });
  const agents = [claude, ...Array.from({ length: 600 }, (_, i) => row(1000 + i, 900, 'node.exe', T0 + 10, { cmd: `node C:/work/shop-app/pkg${i % 40}/deep/er/run.js` }))];
  const sampler = createOutsideSampler({
    snapshot: async () => { c.t += 20; return agents; }, cpus: () => cpuTimes(2, T_A), sleep: async (ms) => { c.t += ms; },
    exitHook: false, ...common, fsx, now: () => c.t,
  });
  const v1 = await sampler.sample({ leasePids: [] });
  assert.equal(v1.ok, true);
  assert.ok(calls.n > 0);
  const first = calls.n;
  assert.ok(first <= 40 * 6, `first reading: ${first}`); // one walk per folder, not one per process
  c.t += 5000;
  calls.n = 0;
  await sampler.sample({ leasePids: [] });
  assert.equal(calls.n, 0);
  // after a few minutes the answers are asked for again
  c.t += 6 * 60_000;
  await sampler.sample({ leasePids: [] });
  assert.ok(calls.n > 0 && calls.n <= first);
  sampler.close();
});

// ---------------------------------------------------------------- the app's own key

test('maskCommand: the key in the address fragment never shows, however the browser was started', () => {
  const key = ['aB3', 'xY7', 'qW9', 'eR5', 'tZ1', 'uI2', 'oP4', 'lK6', 'jH8', 'gF0'].join('');
  const url = `http://127.0.0.1:50321/#k=${key}`;
  const lines = [
    `msedge.exe --app=${url}`,
    `"C:\\Program Files\\Browser\\chrome.exe" --new-window --app="${url}"`,
    `rundll32 url.dll,FileProtocolHandler ${url}`,
    `xdg-open ${url}`,
    `open ${url}`,
    `cmd /c start "" "${url}"`,
    `firefox -new-window ${url}`,
    `google-chrome --app=${url.replace('#k=', '#x=1&k=')}`,
    `tool ${url.replace('#', '?z=1#')}`,
    `open http://127.0.0.1:50321/#${key}`,
  ];
  for (const l of lines) {
    const out = maskCommand(l);
    assert.ok(!out.includes(key), `${l} -> ${out}`);
    assert.ok(!out.includes(key.slice(0, 12)), `${l} -> ${out}`);
    assert.match(out, /127\.0\.0\.1:50321/, l); // the address itself stays readable
  }
  assert.equal(maskCommand('curl https://example.com/docs#intro'), 'curl https://example.com/docs#***');
  assert.equal(maskCommand('echo # a comment'), 'echo # a comment');
});

// ---------------------------------------------------------------- passwords in common command forms

test('maskCommand: passwords of common tools and forms are masked, ordinary short flags stay readable', () => {
  const pw = ['zor', 'pq', '81x'].join('');
  const cases = [
    [`curl -u bob:${pw} https://example.com/api`, 'bob:'],
    [`curl --user bob:${pw} https://example.com/api`, 'bob:'],
    [`curl --proxy-user bob:${pw} https://example.com`, 'bob:'],
    [`redis-cli -h cache.example -a ${pw} ping`, '-h cache.example'],
    [`redis-cli.exe -a ${pw}`, null],
    [`docker login -u bob -p ${pw} registry.example`, '-u bob'],
    [`sqlcmd -S srv -U sa -P ${pw} -Q "select 1"`, '-U sa'],
    [`sqlcmd -S srv -U sa -P${pw}`, '-U sa'],
    [`mysql -u root -p${pw} db`, '-u root'],
    [`psexec \\\\host -u bob -p ${pw} cmd`, '-u bob'],
    [`PGPASSWORD=${pw} psql -h db -U bob`, 'psql -h db'],
    [`tool postgres://bob:${pw}@db.example/x`, 'db.example'],
    [`scp bob:${pw}@host.example:/x .`, 'host.example'],
    [`tool --password ${pw} --port 80`, '--port 80'],
    [`tool --password=${pw}`, null],
    [`tool --token ${pw}`, null],
    [`tool --api-key ${pw}`, null],
    [`curl -H "Authorization: Basic ${pw}" https://example.com`, 'https://example.com'],
    [`curl -H 'Authorization: Token ${pw}' https://example.com`, 'https://example.com'],
    [`openssl rsa -passin pass:${pw} -in k.pem`, '-in k.pem'],
    [`net use Z: \\\\srv\\share ${pw} /user:bob`, '/user:bob'],
    [`python -c "x={'password': '${pw}', 'name': 'keep'}"`, "'name': 'keep'"],
    [`curl -X POST https://hooks.slack.com/services/T0000/B0000/${pw}`, 'hooks.slack.com'],
  ];
  for (const [input, kept] of cases) {
    const out = maskCommand(input);
    assert.ok(!out.includes(pw), `${input} -> ${out}`);
    assert.match(out, /\*\*\*/, input);
    if (kept) assert.ok(out.includes(kept), `${input} -> ${out}`);
  }
  const plain = [
    'node server.js -p 8080',
    'docker run -p 8080:80 -u root nginx',
    'ls -a',
    'redis-server --port 6379',
    'ssh -p 2222 -a host',
    'sqlcmd -S srv -E -Q "select 1"',
    'curl -s -o out.txt https://example.com/a?b=1',
    'psql -U bob -h db -p 5432',
    'net use Z: \\\\srv\\share /persistent:yes',
    'python -c "x={\'name\': \'keep\'}"',
  ];
  for (const c of plain) assert.equal(maskCommand(c), c);
});

test('every shared runtime and shell is marked shared under its usual names, an ordinary program is not', () => {
  const names = [
    'python3', 'python3.12', 'python3.exe', 'python.exe', 'pythonw.exe', 'pythonw3.12', 'py.exe', 'nodejs', 'node.exe', 'npm', 'npm.cmd', 'npx', 'pnpm', 'yarn', 'tsx',
    'sh', 'sh.exe', 'zsh', 'dash', 'fish', 'ash', 'ksh', 'bash.exe', 'deno', 'deno.exe', 'bun', 'bun.exe', 'bunx', 'ruby', 'ruby3.2', 'java', 'javaw.exe', 'dotnet', 'dotnet.exe',
    'perl', 'php', 'pwsh', 'powershell.exe', 'cmd.exe', 'wscript', 'cscript',
  ];
  const prev = names.map((n, i) => row(500 + i, 1, n, T0, { cpuMs: 0 }));
  const cur = names.map((n, i) => row(500 + i, 1, n, T0, { cpuMs: 100 }));
  const v = view(prev, cur);
  for (const [i, n] of names.entries()) {
    const g = v.groups.find((x) => x.procs.some((p) => p.pid === 500 + i));
    assert.ok(g && g.shared === true, `${n} -> ${g?.key}`);
  }
  const ordinary = ['pythonista', 'nodemon', 'shopsync', 'shell-companion', 'javelin', 'rubyist', 'bunny', 'dashboard', 'fisher', 'zshell', 'denote'];
  const v2 = view(ordinary.map((n, i) => row(600 + i, 1, n, T0)), ordinary.map((n, i) => row(600 + i, 1, n, T0, { cpuMs: 100 })));
  for (const g of v2.groups) assert.equal(g.shared, undefined, g.key);
});

test('while the helper is down the page says why and that it is tried again after a pause, then the list recovers on its own', async () => {
  const clock = { t: T0 };
  noteNative('ac-proc failed 3 times in a row; next try in about 5 s');
  let up = false;
  const mk = () => ({ dead: false, pid: 5, snap: async () => { clock.t += 10; return [row(300, 1, 'w.exe', T0, { cpuMs: 0 })]; }, close() {} });
  const s = createOutsideSampler({ ...common, platform: 'win32', now: () => clock.t, startHelper: () => (up ? mk() : null), cpus: () => cpuTimes(2, T_A), sleep: async (ms) => { clock.t += ms; }, exitHook: false });
  const down = await s.sample();
  assert.equal(down.ok, false);
  assert.match(down.error, /next try in about 5 s/);
  assert.match(down.error, /after a pause/);
  up = true;
  noteNative(null);
  const back = await s.sample();
  assert.equal(back.ok, true);
  s.close();
});

// ---------------------------------------------------------------- drives that must not be touched (Windows)

const driveRig = (kinds, files = ['D:/work/app/.git', 'E:/work/app/.git', 'C:/work/app/.git', 'F:/work/app/.git']) => {
  const calls = [];
  const inner = fakeFs(files);
  const fsx = { ...inner, exists: (p) => { calls.push(p); return inner.exists(p); } };
  const find = makeProjectFinder({ fsx, homeDir: 'C:/Users/dev', systemRoot: 'C:\\Windows', now: () => T0, platform: 'win32', driveKind: (l) => kinds[l] });
  return { calls, find };
};

test('project lookup: a share and a drive that is not a fixed disk are never checked, the system drive is, whatever the type says', () => {
  const { calls, find } = driveRig({ c: 'fixed', d: 'fixed', e: 'other' });
  assert.equal(find('node D:/work/app/run.js'), 'app');
  assert.equal(find('node E:/work/app/run.js'), null);
  assert.equal(find('node "//fileserver/share/work/app/run.js"'), null);
  assert.equal(find('node //fileserver/share/work/app/run.js'), null);
  assert.ok(!calls.some((p) => p.startsWith('E:') || p.startsWith('//')), calls.join(' '));
});

test('project lookup: a drive whose type is not known yet is skipped, except the system drive, and the skip is not remembered', () => {
  const kinds = {};
  const { calls, find } = driveRig(kinds);
  assert.equal(find('node F:/work/app/run.js'), null);
  assert.equal(calls.length, 0, 'no check while the type is unknown');
  assert.equal(find('node C:/work/app/run.js'), 'app'); // the system drive is checked at once
  kinds.f = 'fixed'; // the type arrives
  assert.equal(find('node F:/work/app/run.js'), 'app', 'the earlier skip did not become "no project"');
  assert.ok(calls.some((p) => p.startsWith('F:')));
});

test('project lookup: other systems are unchanged, the drive seam is not asked', () => {
  const inner = fakeFs(['E:/work/app/.git']);
  const find = makeProjectFinder({ fsx: inner, homeDir: '/home/dev', systemRoot: '/', now: () => T0, platform: 'linux', driveKind: () => { throw new Error('asked'); } });
  assert.equal(find('node E:/work/app/run.js'), 'app');
});

test('drive kinds: asking never waits, the answer comes once the list has been read, a failed read is tried again later', async () => {
  let release;
  const t = { now: T0 };
  let reads = 0;
  const list = () => { reads += 1; return reads === 1 ? Promise.reject(new Error('no')) : new Promise((r) => { release = () => r(parseDriveList('C:=3\r\nD:=4\r\nE:=2\r\n')); }); };
  const kind = createDriveKinds({ list, now: () => t.now, retryMs: 1000, refreshMs: 60_000 });
  assert.equal(kind('c'), undefined); // starts the first read and answers at once
  await new Promise((r) => setImmediate(r));
  assert.equal(kind('c'), undefined); // failed read, too early to try again
  assert.equal(reads, 1);
  t.now += 1500;
  assert.equal(kind('c'), undefined); // second read started, still pending: no wait
  await new Promise((r) => setImmediate(r));
  assert.equal(reads, 2);
  release();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(['c', 'd', 'e', 'z'].map((l) => kind(l)), ['fixed', 'other', 'other', 'other']);
});

test('drive kinds: only type 3 is a fixed disk', () => {
  const m = parseDriveList('C:=3\nD:=5\nZ:=4\nnoise\n');
  assert.deepEqual([...m], [['c', 'fixed'], ['d', 'other'], ['z', 'other']]);
});

// ---------------------------------------------------------------- End asks for a fresh reading

test('sample({ fresh }): a program that started within the last 400 ms is in the reading End acts on', async () => {
  const c = { t: T0 };
  let late = false;
  const snapshot = async () => { c.t += 20; return [row(300, 1, 'worker.exe', T0, { cpuMs: c.t - T0 }), ...(late ? [row(777, 1, 'late.exe', c.t - 50, { cpuMs: 5 })] : [])]; };
  const sampler = createOutsideSampler({
    snapshot, cpus: () => cpuTimes(2, T_A), sleep: async (ms) => { c.t += ms; }, exitHook: false, ...common, now: () => c.t,
  });
  await sampler.sample({ leasePids: [] });
  c.t += 100;
  late = true;
  const cached = await sampler.sample({ leasePids: [] });
  assert.equal(procOf(cached, 777), undefined, 'an ordinary call within 400 ms answers from the last reading');
  const fresh = await sampler.sample({ leasePids: [], fresh: true });
  assert.ok(procOf(fresh, 777), 'a fresh call reads again');
  sampler.close();
});

// ---------------------------------------------------------------- the pre-cut

test('maskCommand: a very long line is cut early, the shown 300 characters are the same, a secret at the cut is never half shown', () => {
  const filler = 'a '.repeat(995); // 1990 characters
  const token = ['AKIA', 'QX7L', 'M2VB', '9NC4', 'ZR1T'].join('');
  const half = `${filler}${token}`; // the token runs over character 2000
  assert.ok(half.length > 2000 && half.indexOf(token) < 2000);
  for (const max of [300, 5000]) {
    const out = maskCommand(half, max);
    assert.ok(!out.includes('AKIA'), `${max}: ${out.slice(-60)}`);
    assert.ok(!out.includes(token.slice(0, 8)), `${max}: ${out.slice(-60)}`);
  }
  assert.match(maskCommand(`node run.js --token=${token} ${'y '.repeat(2000)}`), /^node run.js --token=\*\*\* y y/);
});
