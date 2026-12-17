// One reading of "this final message is a planned handoff" (0.36.20). The SubagentStop hook (the lead's "handed off, spawn a fresh worker" notice,
// and the end-of-run guard) and scripts/release-watch.mjs (the partial-share check) both call it, so the two can no longer disagree.
//
// Why: a worker that hits its context limit writes a handoff but, because the reporting contract asks for a STATUS line first, often closes with
// "STATUS: partial. Handoff at <path>" instead of the exact line "DONE: partial, handoff at <path>". Two readers each took only the exact line.
//
// A final message is a planned handoff when ALL of these hold:
//   1. its STATUS line (the first one) says partial, or it has none and carries the exact DONE phrase (a done, blocked or failed worker never qualifies);
//   2. it names a .md file (a real path: no <>"'|*? so a quoted rule or "<path>" never counts) in one of three ways:
//      form 1 "exact": the words "DONE: partial, handoff at <path>" on a line, after an optional "STATUS: partial." prefix;
//      form 2 "declared": a "Handoff:" or "Handoff at" label on a line (also after that prefix) followed by the path;
//      form 3 "named": a path whose FILE NAME contains "handoff" and ends .md, anywhere in the text;
//   3. the file is the worker's own. The worker wrote it (Write, Edit, MultiEdit or a shell redirect; a failed shell call still counts unless its error is about the write) or the plugin named it as the
//      worker's record in a notice the worker received. That proof is what lets a DECLARED file (form 1 or 2) have any name: "DONE: partial, handoff at
//      notes/state.md" counts when the worker wrote state.md itself. A state, detail or notes file only mentioned in prose, a file the worker did not
//      write, and form 3 with no proof stay partial. Form 1 with a file name that contains "handoff" needs no proof, except that it must not be the
//      handoff the worker was STARTED from (its name is in the brief) unless the worker also wrote it.
// Pure: no disk access unless the caller passes `exists` (the hook does, release-watch does not, so a cleaned temp folder never flips a verdict).

export const STATUS_LINE_RE = /^[\s>*_`#-]*STATUS:\s*(done|partial|paused|blocked|fail(?:ed)?)/im;
export const HANDOFF_PATH_MAX = 300;

export const nameOf = (p) => String(p || '').split(/[\\/]+/).pop().toLowerCase();
export const isHandoffPath = (p) => typeof p === 'string' && nameOf(p).includes('handoff') && nameOf(p).endsWith('.md');

// The one name for a status word: failed is fail, and paused (a worker that stopped part-way and will be resumed) is partial (0.36.21).
// Partial and not blocked, because a blocked worker cannot go on without an answer, while a paused one has work left and can be carried on from its handoff.
export const normStatus = (v) => { const s = String(v || '').toLowerCase(); return s === 'failed' ? 'fail' : s === 'paused' ? 'partial' : s; };

// The status a message gives: done, partial, blocked or fail, else null.
export function statusOf(msg) {
  const m = STATUS_LINE_RE.exec(String(msg || ''));
  return m ? normStatus(m[1]) : null;
}

// File names (lowercase) a shell command writes that are .md files: a redirect (>, >>) or tee to a path (cat > x <<EOF, echo >>, tee -a); a directory is not a name.
const BASH_MD_G = /(?:>>?|\btee\b(?:\s+-\w+)*)\s*["']?(?:[^\s"'|;&<>]*[\\/])?([^\s"'|;&<>\\/]+\.md)\b/gi;
// A node or python one-liner that appends to or writes a .md file counts the same (appendFileSync('x.md', ...), open('x.md', 'a')).
const SCRIPT_MD_G = /(?:appendFile(?:Sync)?|writeFile(?:Sync)?)\(\s*["']([^"']+\.md)["']|\bopen\(\s*["']([^"']+\.md)["']\s*,\s*["'][aw]/gi;
// A path kept in a variable: F=<path>.md; cat >> "$F" <<EOF ... (shell), p='<path>.md'; fs.appendFileSync(p, ...) (node one-liner). Workers write the long handoff path
// once into a variable and use it several times in the same command; resolve those before reading the targets.
const VAR_ASSIGN_G = /(?:^|[\s;&|(,]|\bexport\s+|\blocal\s+)([A-Za-z_]\w*)\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)'|([^\s"'`;&|()<>,]+))/g;
const SCRIPT_VAR_G = /(?:appendFile(?:Sync)?|writeFile(?:Sync)?)\(\s*([A-Za-z_]\w*)\s*,/g;
function varMap(cmd) {
  const vars = new Map();
  for (const m of cmd.matchAll(VAR_ASSIGN_G)) vars.set(m[1], m[2] ?? m[3] ?? m[4] ?? '');
  return vars;
}
const EXPAND_MAX = 200000;
function expandVars(cmd, vars) {
  let t = cmd;
  if (vars.size) for (let k = 0; k < 3; k++) {
    t = t.replace(/\$\{(\w+)\}|\$(\w+)/g, (all, a, b) => (vars.has(a || b) ? vars.get(a || b) : all));
    if (t.length > EXPAND_MAX) return cmd; // a variable that quotes itself must not grow without limit
  }
  return t;
}
export function bashMdNames(cmd) {
  if (typeof cmd !== 'string' || !/\.md\b/i.test(cmd)) return [];
  const vars = varMap(cmd); const text = expandVars(cmd, vars);
  const out = [...text.matchAll(BASH_MD_G)].map((m) => m[1].toLowerCase());
  for (const m of text.matchAll(SCRIPT_MD_G)) out.push(nameOf(m[1] || m[2]));
  for (const m of text.matchAll(SCRIPT_VAR_G)) { const v = vars.get(m[1]); if (v && /\.md$/i.test(v)) out.push(nameOf(v)); }
  return [...new Set(out)];
}
// PowerShell: Add-Content / Set-Content / Out-File / Tee-Object to a .md path (literal or in a $variable), and the same redirects as the shell.
const PS_WRITE_G = /\b(?:Add-Content|Set-Content|Out-File|Tee-Object)\b([^|;\n]*)/gi;
export function psMdNames(cmd) {
  if (typeof cmd !== 'string' || !/\.md\b/i.test(cmd)) return [];
  const vars = new Map();
  for (const m of cmd.matchAll(/\$(\w+)\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)')/g)) vars.set(m[1], m[2] ?? m[3]);
  const text = vars.size ? cmd.replace(/\$\{(\w+)\}|\$(\w+)/g, (all, a, b) => (vars.has(a || b) ? vars.get(a || b) : all)) : cmd;
  const out = [...text.matchAll(BASH_MD_G)].map((m) => m[1].toLowerCase());
  for (const m of text.matchAll(PS_WRITE_G)) {
    const t = /-(?:Path|FilePath|LiteralPath)\s+["']?([^\s"'|;]+)/i.exec(m[1]) || /^\s*["']?([^\s"'|;-][^\s"'|;]*)/.exec(m[1]);
    if (t && /\.md$/i.test(t[1])) out.push(nameOf(t[1]));
  }
  return [...new Set(out)];
}
// The same, only the handoff files (the FILE NAME matches *handoff*.md); a directory named handoff does not count.
export const bashHandoffNames = (cmd) => bashMdNames(cmd).filter((n) => n.includes('handoff'));

// Handoff .md file names in a text (the brief), lowercase.
const NAME_G = /[^\s`"'<>|*?()[\],;\\/:]*handoff[^\s`"'<>|*?()[\],;\\/:]*\.md\b/gi;
export const handoffNamesIn = (text) => new Set([...String(text || '').matchAll(NAME_G)].map((m) => m[0].toLowerCase()));

// What the plugin's notice says about the worker's own record: "the record is at <path>;" (context notice, hard-stop deny, end guard).
const RECORD_RE = /the record is at\s+([^;\r\n]{1,400}?\.md)(?=;|:\s|\\?")/i;
function attachText(a) {
  const parts = [];
  for (const k of ['stdout', 'content', 'text', 'additionalContext']) {
    const v = a[k];
    if (typeof v === 'string') parts.push(v); else if (Array.isArray(v)) for (const x of v) if (typeof x === 'string') parts.push(x);
  }
  return parts.join(' ');
}

// --- What counts as work after the handoff (0.36.20) ----------------------------------------------------------
// Read from what the stored workers really do after their last write to the handoff file (231 workers with such a write, 48 made calls after it): they look at a
// task's output (cat, tail, grep, Read), check git (status, log, rev-parse, ls-remote), commit and push, remove a node_modules junction, stop a background job, write a note
// into another .md, send a message. Those do not change the work, so the handoff still describes where the worker stopped. WORK is any call that does:
//   - Write, Edit, MultiEdit or NotebookEdit of a file that is not a .md;
//   - a shell command that runs a program (node, python, npm, a test or build, a resource-queue job other than "status"), redirects output into a file that is
//     not a .md or /dev/null, edits in place (sed -i), deletes with find, or changes the tree with git (checkout, switch, merge, rebase, reset, pull, restore, apply, cherry-pick, clean, rm, mv, stash);
//   - any tool that is not a look (an Agent spawn, an MCP call).
// NOT work: Read, Grep, Glob, ToolSearch, WebSearch, WebFetch, TaskStop, TaskOutput, Monitor, SendMessage, TodoWrite; a write to a .md file; a shell command made only of
// look commands (cat, head, tail, grep, ls, sed -n, find, wc, echo, test, cd ...), git bookkeeping (add, commit, push, status, log, diff, show, rev-parse, ls-remote, fetch, branch, remote, rev-list, describe, ls-files)
// and tidying (rm, rmdir, kill, taskkill). Same words for PowerShell (Get-*, Test-Path, Select-String, Remove-Item, ...).
const LOOK_TOOLS = new Set(['Read', 'Grep', 'Glob', 'ToolSearch', 'WebSearch', 'WebFetch', 'TaskStop', 'TaskOutput', 'Monitor', 'SendMessage', 'TodoWrite', 'SubagentHandback']);
const LOOK_CMDS = new Set(['cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'ls', 'cut', 'wc', 'echo', 'printf', 'test', '[', '[[', 'stat', 'find', 'sed', 'sort', 'uniq', 'tr', 'diff', 'cmp', 'pwd', 'date', 'true', 'false', 'which', 'type', 'file', 'du', 'df', 'jq', 'basename', 'dirname', 'realpath', 'readlink', 'cd', 'export', 'set', 'unset', 'source', 'sleep', 'wait']);
const TIDY_CMDS = new Set(['rm', 'rmdir', 'kill', 'taskkill', 'del', 'unlink']);
const GIT_OK = new Set(['add', 'commit', 'push', 'status', 'log', 'diff', 'show', 'rev-parse', 'ls-remote', 'fetch', 'branch', 'remote', 'rev-list', 'describe', 'ls-files', 'config', 'blame', 'shortlog', 'tag']);
const PS_OK = /^(?:get|test|select|measure|where|sort|format|out|write-(?:output|host)|set-location|remove-item|stop-process|start-sleep|split-path|join-path|resolve-path)\b/i;
const unheredoc = (cmd) => String(cmd || '').replace(/<<-?\s*(["']?)(\w+)\1[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, ' ');
// Shell words split on unquoted && || ; | & and newlines. Returns [{ words, redirect }] (redirect: the first output target, else null).
function shellSegments(cmd) {
  const segs = []; let words = []; let w = ''; let has = false; let q = ''; let redir = null; let expectTarget = false;
  const endWord = () => { if (has) { if (expectTarget) { redir = redir || w; expectTarget = false; } else words.push(w); } w = ''; has = false; };
  const endSeg = () => { endWord(); if (words.length || redir) segs.push({ words, redirect: redir }); words = []; redir = null; expectTarget = false; };
  const s = unheredoc(cmd);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { if (ch === q) q = ''; else if (ch === '\\' && q === '"' && i + 1 < s.length) { w += s[++i]; has = true; } else { w += ch; has = true; } continue; }
    if (ch === '"' || ch === "'") { q = ch; has = true; continue; }
    if (ch === '\\' && i + 1 < s.length) { w += s[++i]; has = true; continue; }
    if (ch === '\n' || ch === ';' || ch === '|') { endSeg(); if (s[i + 1] === ch && ch === '|') i++; continue; }
    if (ch === '&') { if (s[i + 1] === '>') { i++; endWord(); expectTarget = true; continue; } if (s[i - 1] === '>' || s[i - 1] === '<') { w += ch; has = true; continue; } endSeg(); if (s[i + 1] === '&') i++; continue; }
    if (ch === '>' || ch === '<') {
      if (/^\d+$/.test(w) && has) { w = ''; has = false; } else endWord();
      if (ch === '>') { if (s[i + 1] === '>') i++; if (s[i + 1] === '&') { i++; while (/\d|-/.test(s[i + 1] || '')) i++; } else expectTarget = true; } else if (s[i + 1] === '<') i++;
      continue;
    }
    if (/\s/.test(ch)) { endWord(); continue; }
    w += ch; has = true;
  }
  endSeg();
  return segs;
}
function gitIsWork(words) {
  let i = words.indexOf('git') + 1;
  while (i < words.length && (words[i] === '-C' || words[i] === '-c')) i += 2;
  while (i < words.length && /^-/.test(words[i])) i++;
  const sub = words[i];
  if (!sub || !GIT_OK.has(sub)) return true;
  if (sub === 'branch' && words.slice(i + 1).some((a) => /^-(?:d|D|m|M|f|c|C)$/.test(a))) return true;
  return false;
}
export function shellIsWork(cmd, powershell = false, mdWrite = false) {
  if (typeof cmd !== 'string' || !cmd.trim()) return false;
  const text = powershell ? cmd : expandVars(cmd, varMap(cmd)); // a redirect into "$F" is judged by the file F names
  for (const { words, redirect } of shellSegments(text)) {
    if (redirect && !/\.md$/i.test(redirect) && !/^(?:\/dev\/null|nul|\$null)$/i.test(redirect)) return true;
    let i = 0; while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++;
    let a = words.slice(i); if (!a.length) continue;
    if (a[0].toLowerCase() === 'cmd') { const j = a.findIndex((x) => /^\/\/?c$/i.test(x)); if (j >= 0) a = a.slice(j + 1); if (!a.length) continue; }
    const head = a[0].replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
    if (head === 'git') { if (gitIsWork(a)) return true; continue; }
    if (head === 'node' && a.some((x) => /resource-queue\.mjs$/i.test(x))) {
      const k = a.findIndex((x) => /resource-queue\.mjs$/i.test(x)); const rest = a.slice(k + 1);
      if (rest[0] === 'status') continue;
      if (rest.includes('git')) { if (gitIsWork(rest.slice(rest.indexOf('git')))) return true; continue; }
      return true;
    }
    if (head === 'sed') { if (a.some((x) => /^-[a-z]*i/.test(x) || x === '--in-place')) return true; continue; }
    if (head === 'find') { if (a.some((x) => x === '-delete' || x === '-exec' || x === '-execdir')) return true; continue; }
    if (LOOK_CMDS.has(head) || TIDY_CMDS.has(head)) continue;
    if (powershell && (PS_OK.test(head) || (mdWrite && /^(?:add-content|set-content|out-file|tee-object)$/i.test(head)))) continue;
    return true;
  }
  return false;
}
// true when this tool call is work (see above). input is the tool_use input.
export function isWorkCall(name, input) {
  const inp = input || {};
  if (LOOK_TOOLS.has(name)) return false;
  if (name === 'Write' || name === 'Edit' || name === 'MultiEdit' || name === 'NotebookEdit') return !nameOf(inp.file_path || inp.notebook_path).endsWith('.md');
  if (name === 'Bash') return shellIsWork(inp.command);
  if (name === 'PowerShell') return shellIsWork(inp.command, true, psMdNames(inp.command).length > 0);
  return true;
}

// What a shell says when a write did not happen (bash, and PowerShell: cannot find path, access denied, could not find a part of the path).
const WRITE_FAILED_RE = /no such file or directory|permission denied|cannot create|cannot find (?:path|drive)|could not find (?:a part of the path|file|path)|access to the path|access is denied|is a directory|read-only file system|not a directory/;
const resultText = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (x && typeof x.text === 'string' ? x.text : '')).join('\n') : '').slice(0, 4000);
// The worker's own evidence, fed with transcript records (parsed JSON objects) in order. Cheap per record: no stringify, no disk.
export function createEvidence() {
  const events = []; // one per assistant tool call, in order: { id, names (.md files it writes), work, file (a Write/Edit tool, so a failed result means it did nothing), shell (a failed shell call may still have written) }
  const failed = new Map(); // tool_use id of a call that ended in an error -> its error text
  const notices = new Set(); // names of records the plugin named as the worker's own
  let briefNames = new Set();
  // A failed Write/Edit did nothing at all. A failed shell call may still have written: a heredoc into the handoff followed by a failing command ends in an error
  // too, so it keeps its file names (and its work flag) unless the error text names one of them or says the write itself failed.
  const settled = () => events.map((e) => {
    if (!e.id || !failed.has(e.id)) return e;
    if (e.file) return { ...e, names: [], work: false };
    if (!e.shell || !e.names.length) return { ...e, names: [] };
    const msg = failed.get(e.id).toLowerCase();
    return WRITE_FAILED_RE.test(msg) || e.names.some((n) => msg.includes(n)) ? { ...e, names: [] } : e;
  });
  const nameSet = (a) => (a instanceof Set ? a : new Set(a));
  return {
    setBrief(text) { briefNames = handoffNamesIn(text); },
    addOwn(path) { if (isHandoffPath(path)) notices.add(nameOf(path)); },
    feed(o) {
      if (!o || typeof o !== 'object') return;
      if (o.attachment && typeof o.attachment === 'object') {
        const t = attachText(o.attachment);
        if (t && /the record is at/i.test(t)) { const m = RECORD_RE.exec(t); if (m && isHandoffPath(m[1])) notices.add(nameOf(m[1])); }
        return;
      }
      const c = o.message && o.message.content;
      if (!Array.isArray(c)) return;
      for (const b of c) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'tool_use' && o.type !== 'user') {
          let names = []; let file = false;
          if (['Write', 'Edit', 'MultiEdit'].includes(b.name) && b.input && nameOf(b.input.file_path).endsWith('.md')) { names = [nameOf(b.input.file_path)]; file = true; }
          else if (b.name === 'Bash' && b.input) names = bashMdNames(b.input.command);
          else if (b.name === 'PowerShell' && b.input) names = psMdNames(b.input.command);
          else if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(b.name)) file = true;
          const work = isWorkCall(b.name, b.input);
          // .md names a write-capable call of the worker mentions (a shell, a Write or Edit of a script): the file proof needs one that is work and did not fail
          const mentions = work && (b.name === 'Bash' || b.name === 'PowerShell' || ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(b.name)) ? mdTokens(b.input) : [];
          events.push({ id: b.id || null, names, file, shell: b.name === 'Bash' || b.name === 'PowerShell', work, mentions });
        } else if (b.type === 'tool_result' && b.is_error === true && b.tool_use_id) failed.set(b.tool_use_id, resultText(b.content));
      }
    },
    // Settled view: a write whose tool_result is an error is not a write.
    // writtenMd: every .md file the worker wrote. written: only the handoff-named ones (the limit rule and the hook's end guard use it).
    get writtenMd() { const out = new Set(); for (const e of settled()) for (const n of e.names) out.add(n); return out; },
    get written() { return new Set([...this.writtenMd].filter((n) => n.includes('handoff'))); },
    // own: what a declared handoff may be (the hook): any .md the worker wrote, plus the records the plugin named as its own.
    get own() { const w = this.writtenMd; for (const n of notices) w.add(n); return w; },
    get briefNames() { return briefNames; },
    // Lowercase .md names that a work call of the worker mentions, failed calls left out by the same rule as writtenMd (a failed Write or Edit did nothing; a failed shell call
    // keeps them unless its error is about the write or names the file).
    get touched() {
      const out = new Set();
      for (const e of events) {
        if (!e.mentions.length) continue;
        if (e.id && failed.has(e.id)) {
          if (e.file) continue;
          const msg = failed.get(e.id).toLowerCase();
          if (WRITE_FAILED_RE.test(msg)) continue;
          for (const n of e.mentions) if (!msg.includes(n)) out.add(n);
        } else for (const n of e.mentions) out.add(n);
      }
      return out;
    },
    // Number of calls so far (a position for reports) and, for a set of file names, the position of the last successful write to any of them (-1 none).
    get length() { return events.length; },
    lastWrite(names) { const set = nameSet(names); const ev = settled(); for (let i = ev.length - 1; i >= 0; i--) if (ev[i].names.some((n) => set.has(n))) return i; return -1; },
    // Calls after position `pos` that are work (see isWorkCall).
    workAfter(pos) { return settled().slice(pos + 1).filter((e) => e.work).length; },
  };
}

// --- The reading ---------------------------------------------------------------------------------------------
const clean = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, HANDOFF_PATH_MAX);
// Form 1: the exact words on a line, after an optional "STATUS: partial." prefix (the reporting contract's first line merged with the handoff line).
const DONE_LINE_RE = /^[\s>*_`#-]*(?:STATUS:\s*partial\b[\s.,;:*_`–—-]*)?(?:\*\*)?DONE:\s*partial,\s*handoff at\s+`?([^`<>"'|*?\r\n]+?\.md)`?(?=$|[\s.,;:)*_\]])/i;
// Form 2: a "Handoff:" / "Handoff at" label on a line (after the same optional prefix), then one path: in backticks (spaces allowed) or bare.
const LABEL_LINE_RE = /^[\s>*_`#-]*(?:[-*]\s+)?(?:STATUS:\s*partial\b[\s.,;:*_`–—-]*)?\**handoff(?:\s+(?:file|record|note|doc(?:ument)?))?\**\s*(?::|\bat\b)\**\s*(?:`([^`\r\n<>"'|*?]+?\.md)`|([^\s`<>"'|*?()[\],;]+\.md))(?=$|[\s.,;:)*_\]])/i;
// Form 3: a handoff .md path anywhere in the text, in backticks (spaces allowed) or bare after a boundary (never after "<task>-").
const PATH_TOKEN_G = /`([^`\r\n<>"'|*?]+?\.md)`|(?<=^|[\s"'(\[,;:=])([^\s`"'<>|*?()[\],;]*handoff[^\s`"'<>|*?()[\],;]*\.md)\b/gi;

// plannedHandoff(msg, { own, brief, exists }) -> { path, form } | null
//   own: Set of lowercase file names the worker wrote or was given as its record (createEvidence().own); none = form 1 with a handoff-named file only
//   brief: Set of lowercase handoff names in the worker's brief (createEvidence().briefNames): a handoff it was started from
//   exists: optional (path) => boolean, checked on the path as written (the hook passes a disk check; release-watch passes none)
//   needOwn: every form needs the worker's own write of the file (release-watch's count; the hook lets a handoff-named file in the exact words stand alone)
export function plannedHandoff(msg, { own = new Set(), brief = new Set(), exists = null, needOwn = false } = {}) {
  const text = String(msg || '');
  const st = statusOf(text);
  if (st && st !== 'partial') return null;
  const ok = (path) => !exists || exists(path);
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) { // the last valid line wins (workers add lines after it)
    const m = DONE_LINE_RE.exec(lines[i].trim());
    if (!m) continue;
    const path = clean(m[1]);
    const name = nameOf(path);
    if (!name.endsWith('.md')) continue;
    // A handoff-named file needs no proof (but not the one it was started from); any other name must be a file the worker wrote itself.
    if (needOwn || !isHandoffPath(path) ? !own.has(name) : brief.has(name) && !own.has(name)) continue;
    if (ok(path)) return { path, form: 'exact' };
  }
  if (st !== 'partial') return null; // no STATUS line: only the exact words can mean a handoff
  for (let i = lines.length - 1; i >= 0; i--) { // a declared file: the label names it, the worker's own write proves it, any file name
    const m = LABEL_LINE_RE.exec(lines[i].trim());
    if (!m) continue;
    const path = clean(m[1] || m[2]);
    if (nameOf(path).endsWith('.md') && own.has(nameOf(path)) && ok(path)) return { path, form: 'declared' };
  }
  let best = null;
  for (const m of text.matchAll(PATH_TOKEN_G)) {
    const path = clean(m[1] || m[2]);
    if (!isHandoffPath(path) || !own.has(nameOf(path)) || !ok(path)) continue;
    best = path; // the last own handoff path named wins
  }
  return best ? { path: best, form: 'named' } : null;
}

// Every .md file name (lowercase) in the text values of a tool input: a path with any slashes, a name built from a variable or after a cd, a name inside a script the
// worker wrote. Matching on the name alone is enough for this check.
const MD_TOKEN_RE = /[^\s"'`\\/:<>|;,()=*?[\]{}]{1,255}\.md(?![\w.-])/gi; // bounded: a long unbroken run must not make the scan quadratic
function mdTokens(input) {
  const out = []; const walk = (v, d) => {
    if (typeof v === 'string') { for (const m of v.matchAll(MD_TOKEN_RE)) out.push(m[0].toLowerCase()); } else if (d < 4 && v && typeof v === 'object') for (const x of Object.values(v)) walk(x, d + 1);
  };
  walk(input, 0); return out;
}

// Stored file proof (names the SubagentStop hook found changed during the run) that may be used for this worker. A modified time alone proves nothing: another
// worker, a hook or the plugin itself may change the same file during the run. It counts only for a file that at least one work call of the worker's own names
// (isWorkCall: a program, a script, a write that is not a plain look; a Read, cat, tail or ls is not). One rule for every declared handoff file.
export function usableProof(proven, ev) {
  if (!proven || !proven.size) return new Set();
  return new Set([...proven].filter((n) => ev && ev.touched && ev.touched.has(n)));
}

// The path a final message DECLARES as its handoff (0.36.21): the exact "DONE: partial, handoff at <path>" words or a "Handoff:" / "Handoff at" label (forms 1 and 2),
// never a path that only appears in the text. The last valid line wins. Same status rule as plannedHandoff (a done, blocked or failed report names none; the label
// form needs a partial STATUS line). Returns the path as written (cleaned), else null. The SubagentStop hook stats this file (lib/handoff-file.mjs).
export function declaredHandoffPath(msg) {
  const text = String(msg || '');
  const st = statusOf(text);
  if (st && st !== 'partial') return null;
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = DONE_LINE_RE.exec(lines[i].trim());
    if (m && nameOf(clean(m[1])).endsWith('.md')) return clean(m[1]);
  }
  if (st !== 'partial') return null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = LABEL_LINE_RE.exec(lines[i].trim());
    if (m) { const p = clean(m[1] || m[2]); if (nameOf(p).endsWith('.md')) return p; }
  }
  return null;
}

// release-watch's count (0.36.20): is this partial worker a planned handoff? A stricter reading than the hook's notice. The handoff must be the worker's ending:
//   A. The worker's last report declares the handoff (the exact DONE words or a "Handoff:" label: a report whose plannedHandoff form is exact or declared) and the
//      worker wrote or extended that file itself: planned, also when it ran a test or tidied up between the write and the report. What undoes it is work (isWorkCall)
//      after that report, or a later report that is longer or carries a new status; a short reply to a stale wake-up with no further work does not.
//   B. The last report does not declare it, but the worker met a soft, hard or end-block handoff limit itself (hitLimit) and wrote a handoff-named file: planned only
//      when no work follows its last write to that file (and no later long report, as in A).
//   C. Either way the worker wrote or extended the file itself (ev.writtenMd: its own Write, Edit or shell or PowerShell write; a failed shell call still counts unless its error names the file or says the write failed; the plugin's automatic
//      record alone, or a file it only names, is not enough).
// status: the worker's final status. reports: [{ len, st, pl, seq }] in order: pl = plannedHandoff(text, { own: ev.writtenMd, brief, needOwn: true }) at that time,
// seq = ev.length at that time (the calls made before the report; calls with an index of seq or more came after it).
// proven (0.36.21): lowercase file names the SubagentStop hook found changed during the worker's run (lib/handoff-file.mjs, row in handoff-file.jsonl). It stands
// in for the transcript's own write proof of a declared file (a write by a script the transcript patterns do not know); work after the report still undoes it.
export function plannedFinal({ status, reports, hitLimit, ev, proven = null }) {
  if (status !== 'partial') return false;
  proven = usableProof(proven, ev);
  let ci = -1;
  for (let i = reports.length - 1; i >= 0; i--) { const f = reports[i].pl && reports[i].pl.form; if (f === 'exact' || f === 'declared') { ci = i; break; } }
  if (ci >= 0) {
    if (ev.lastWrite([nameOf(reports[ci].pl.path)]) < 0 && !(proven && proven.has(nameOf(reports[ci].pl.path)))) return false;
    if (ev.workAfter(reports[ci].seq - 1) > 0) return false;
  } else {
    if (!hitLimit || ev.written.size === 0) return false;
    const w = ev.lastWrite([...ev.written]);
    if (w < 0 || ev.workAfter(w) > 0) return false;
    // The reference is the first real report after the write: one with a status or a handoff reading (the declared words or its file name), not an interim line
    // such as "waiting for the tests". With no real report, the first text after the write.
    const after = reports.map((r, i) => i).filter((i) => reports[i].seq > w);
    if (!after.length) return true; // no report after the write: the handoff is the last thing it did
    ci = after.find((i) => reports[i].st || reports[i].pl);
    if (ci === undefined) ci = after[0];
  }
  return reports.slice(ci + 1).every((r) => r.len <= reports[ci].len && (!r.st || r.st === 'partial'));
}
