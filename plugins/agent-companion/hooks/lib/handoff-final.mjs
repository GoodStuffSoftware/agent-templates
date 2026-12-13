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
//   3. the file is the worker's own. The worker wrote it (Write, Edit, MultiEdit or a shell redirect that did not fail) or the plugin named it as the
//      worker's record in a notice the worker received. That proof is what lets a DECLARED file (form 1 or 2) have any name: "DONE: partial, handoff at
//      notes/state.md" counts when the worker wrote state.md itself. A state, detail or notes file only mentioned in prose, a file the worker did not
//      write, and form 3 with no proof stay partial. Form 1 with a file name that contains "handoff" needs no proof, except that it must not be the
//      handoff the worker was STARTED from (its name is in the brief) unless the worker also wrote it.
// Pure: no disk access unless the caller passes `exists` (the hook does, release-watch does not, so a cleaned temp folder never flips a verdict).

export const STATUS_LINE_RE = /^[\s>*_`#-]*STATUS:\s*(done|partial|blocked|fail(?:ed)?)/im;
export const HANDOFF_PATH_MAX = 300;

export const nameOf = (p) => String(p || '').split(/[\\/]+/).pop().toLowerCase();
export const isHandoffPath = (p) => typeof p === 'string' && nameOf(p).includes('handoff') && nameOf(p).endsWith('.md');

// The status a message gives: done, partial, blocked or fail, else null.
export function statusOf(msg) {
  const m = STATUS_LINE_RE.exec(String(msg || ''));
  if (!m) return null;
  const v = m[1].toLowerCase();
  return v === 'failed' ? 'fail' : v;
}

// File names (lowercase) a shell command writes that are .md files: a redirect (>, >>) or tee to a path (cat > x <<EOF, echo >>, tee -a); a directory is not a name.
const BASH_MD_G = /(?:>>?|\btee\b(?:\s+-\w+)*)\s*["']?(?:[^\s"'|;&<>]*[\\/])?([^\s"'|;&<>\\/]+\.md)\b/gi;
export function bashMdNames(cmd) {
  if (typeof cmd !== 'string' || !/\.md\b/i.test(cmd)) return [];
  return [...cmd.matchAll(BASH_MD_G)].map((m) => m[1].toLowerCase());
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

// The worker's own evidence, fed with transcript records (parsed JSON objects) in order. Cheap per record: no stringify, no disk.
export function createEvidence() {
  const pending = new Map(); // tool_use id -> [names of .md files]
  const failed = new Set();
  const writes = new Set(); // names of .md files the worker wrote (the tool call did not fail, or its result is not known)
  const notices = new Set(); // names of records the plugin named as the worker's own
  let briefNames = new Set();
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
          let names = [];
          if (['Write', 'Edit', 'MultiEdit'].includes(b.name) && b.input && nameOf(b.input.file_path).endsWith('.md')) names = [nameOf(b.input.file_path)];
          else if (b.name === 'Bash' && b.input) names = bashMdNames(b.input.command);
          if (!names.length) continue;
          if (b.id) pending.set(b.id, names); else for (const n of names) writes.add(n);
        } else if (b.type === 'tool_result' && b.is_error === true && b.tool_use_id) failed.add(b.tool_use_id);
      }
    },
    // Settled view: a write whose tool_result is an error is not a write.
    // writtenMd: every .md file the worker wrote. written: only the handoff-named ones (the limit rule and the hook's end guard use it).
    get writtenMd() {
      const out = new Set(writes);
      for (const [id, names] of pending) if (!failed.has(id)) for (const n of names) out.add(n);
      return out;
    },
    get written() { return new Set([...this.writtenMd].filter((n) => n.includes('handoff'))); },
    // own: what a declared handoff may be: any .md the worker wrote, plus the records the plugin named as its own.
    get own() { const w = this.writtenMd; for (const n of notices) w.add(n); return w; },
    get briefNames() { return briefNames; },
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
export function plannedHandoff(msg, { own = new Set(), brief = new Set(), exists = null } = {}) {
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
    if (isHandoffPath(path) ? brief.has(name) && !own.has(name) : !own.has(name)) continue;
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

// The second way to know (release-watch only, it has the plugin's handoff-limit rows): a worker whose final status is partial, that met the handoff limit
// (a row for it in handoff-limit.jsonl) and wrote a handoff file itself (evidence.written: its own Write, Edit or shell write that did not fail) handed off,
// whatever its last words say, even with no path in them. A limit row alone (no file made), a blocked, failed or done worker are not planned.
export const plannedByLimit = ({ status, hitLimit, written }) => status === 'partial' && !!hitLimit && !!written && written.size > 0;
