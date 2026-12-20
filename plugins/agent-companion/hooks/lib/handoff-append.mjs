// What a worker stopped at the hard context limit may still do for its handoff, beyond Write/Edit/Read of a handoff .md and plain git
// (hooks/lib/handoff-limit.mjs refusal()). Two things, both default-deny:
//   appendCheck: a Bash command whose ONLY effect is to append literal text to the worker's own auto record (the file the plugin wrote for this
//     very agent). The shell's real quoting rules, parsed here, decide what the text and the path are; anything not recognised is refused.
//   briefDeliverable: the one absolute .md path (a detail, plan or review file) the brief tells this worker to write, so Write/Edit of it passes.
// Code that depends on the platform takes a `platform` argument ('win32' or anything else = posix) and does its own path work with string
// operations (no node:path), so the Windows rules run the same on a Linux machine. Nothing here throws or touches the disk.

// --- Paths -----------------------------------------------------------------------------------------------
// A comparison key for an absolute path, or null when it is not an absolute path this code can name safely (relative, UNC, drive-relative,
// a `..` or a trailing separator or dot segment, a stream or wildcard character on Windows). Two specs name the same file only if their keys
// are equal. win32: the drive letter and every name are lower-cased (NTFS ignores case), / and \ are the same, and with `msys` (a path the
// shell parses, never a path given to Write or Edit) `/c/x` is `C:\x`. posix: exact, case-sensitive.
export function pathKey(spec, platform, msys = false) {
  if (typeof spec !== 'string' || !spec || spec.length > 1000 || /[\u0000-\u001f]/.test(spec)) return null;
  if (platform === 'win32') {
    let m = /^([A-Za-z]):[\\/]+([\s\S]*)$/.exec(spec);
    if (!m && msys) m = /^\/([A-Za-z])(?:\/+([\s\S]*))?$/.exec(spec);
    if (!m) return null;
    const segs = String(m[2] === undefined ? '' : m[2]).split(/[\\/]+/);
    const last = segs[segs.length - 1];
    if (last === '' || last === '.') return null;
    const out = [];
    for (const s of segs) {
      if (s === '.') continue;
      if (s === '..' || /[:*?"<>|]/.test(s)) return null;
      out.push(s.toLowerCase());
    }
    return out.length ? `${m[1].toLowerCase()}:\\${out.join('\\')}` : null;
  }
  if (spec[0] !== '/') return null;
  const segs = spec.split('/');
  const last = segs[segs.length - 1];
  if (last === '' || last === '.') return null;
  const out = [];
  for (const s of segs) {
    if (s === '..') return null;
    if (s !== '' && s !== '.') out.push(s);
  }
  return out.length ? `/${out.join('/')}` : null;
}

// Are two paths the same file? `msysA` / `msysB`: that side was parsed by a shell (so /c/x counts).
export function samePath(a, b, platform, { msysA = false, msysB = false } = {}) {
  const ka = pathKey(a, platform, msysA);
  return ka !== null && ka === pathKey(b, platform, msysB);
}

// --- The shell append --------------------------------------------------------------------------------------
// A word outside quotes may hold only these (a default-deny list; anything else is refused by name below). Non-ASCII text is literal in a shell.
const BARE = /^[A-Za-z0-9_.,:@%+=/-]$/;
const isBare = (c) => BARE.test(c) || c.charCodeAt(0) >= 128;
const WHY_CHAR = {
  ';': 'a second command (;)', '&': 'a second command or background job (&)', '|': 'a pipe',
  '`': 'a backtick', '$': '$ (expansion or substitution)', '(': '( ) (subshell or substitution)', ')': '( ) (subshell or substitution)',
  '{': '{ } (brace expansion)', '}': '{ } (brace expansion)', '*': 'a wildcard', '?': 'a wildcard', '[': 'a wildcard', ']': 'a wildcard',
  '~': '~ (home expansion)', '#': '# (a comment)', '!': '! outside quotes',
  '\\': 'a backslash outside quotes (the shell drops it, so a path written with them names another file: quote the path or use /)',
  '\r': 'a carriage return', '<': '<',
};
const HEREDOC_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Splits the first line of a command into words and the two redirects allowed. Returns { toks, rest } (rest: what follows the first unquoted
// newline) or { why }. A word is { t: 'w', v, q } (q: some part was quoted); a redirect is { t: '>>' } or { t: '<<', delim }.
function lex(s) {
  const toks = [];
  let w = null;
  const end = () => { if (w) { toks.push(w); w = null; } };
  const open = () => { if (!w) w = { t: 'w', v: '', q: false }; return w; };
  let i = 0;
  for (; i < s.length; i += 1) {
    const c = s[i];
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) return { why: 'an unterminated quote' };
      const x = open(); x.v += s.slice(i + 1, j); x.q = true;
      i = j;
    } else if (c === '"') {
      const x = open(); x.q = true;
      let j = i + 1;
      for (; j < s.length && s[j] !== '"'; j += 1) {
        const d = s[j];
        if (d === '$' || d === '`') return { why: `${d === '$' ? '$' : 'a backtick'} inside double quotes (use single quotes)` };
        if (d === '\\') { // inside "...": a backslash escapes only $ ` " \ and a newline; before anything else it stays
          const n = s[j + 1];
          if (n === '$' || n === '`' || n === '"' || n === '\\') { x.v += n; j += 1; continue; }
          if (n === '\n') return { why: 'a backslash before a newline' };
        }
        x.v += d;
      }
      if (j >= s.length) return { why: 'an unterminated quote' };
      i = j;
    } else if (c === ' ' || c === '\t') end();
    else if (c === '\n') { end(); i += 1; return { toks, rest: s.slice(i) }; }
    else if (c === '>') {
      if (w) return { why: 'a redirect glued to the word before it (put a space before >>)' };
      if (s[i + 1] !== '>') return { why: 'a single > would erase the record (only >> appends)' };
      if (/[>&|]/.test(s[i + 2] || '')) return { why: 'a redirect form other than >>' };
      toks.push({ t: '>>' });
      i += 1;
    } else if (c === '<') {
      if (w) return { why: 'a heredoc glued to the word before it' };
      if (s[i + 1] !== '<' || s[i + 2] === '<' || s[i + 2] === '-') return { why: 'a redirect or here-string other than <<\'EOF\'' };
      let j = i + 2;
      while (s[j] === ' ' || s[j] === '\t') j += 1;
      const q = s[j];
      if (q !== "'" && q !== '"') return { why: 'a heredoc whose delimiter is not quoted (the body would be expanded)' };
      const k = s.indexOf(q, j + 1);
      if (k < 0) return { why: 'an unterminated quote' };
      const delim = s.slice(j + 1, k);
      if (!HEREDOC_NAME.test(delim)) return { why: 'a heredoc delimiter that is not a plain word' };
      if (!(k + 1 >= s.length || /[ \t\n]/.test(s[k + 1]))) return { why: 'text glued to the heredoc delimiter' };
      toks.push({ t: '<<', delim });
      i = k;
    } else if (isBare(c)) open().v += c;
    else return { why: WHY_CHAR[c] || `the character ${JSON.stringify(c)}` };
  }
  end();
  return { toks, rest: '' };
}

const MAX_COMMAND = 20000;
export const APPEND_SHAPES = "echo or printf with literal text, then >> <record>; or cat >> <record> <<'EOF' (or cat <<'EOF' >> <record>) with the closing EOF on the last line";

// null when `command` (a Bash command) only appends literal text to `record`, else the reason it is not accepted. `platform`: the rules the
// record path and the path in the command follow ('win32' also reads /c/x as C:\x there). Default-deny: the whole command must be one of
//   echo [-n|-e|-E] <words> >> <record>
//   printf <format> [<words>] >> <record>
//   cat >> <record> <<'EOF' ... EOF    |    cat <<'EOF' >> <record> ... EOF
// with words that are plain or quoted literals; nothing before, after or beside it.
export function appendCheck(command, record, platform = process.platform) {
  if (typeof command !== 'string' || !command.trim()) return 'an empty command';
  if (command.length > MAX_COMMAND) return 'the command is too long';
  if (pathKey(record, platform) === null) return 'the record path is not usable';
  const lx = lex(command);
  if (lx.why) return lx.why;
  const { toks, rest } = lx;
  const head = toks[0];
  if (!head || head.t !== 'w' || head.q || !['echo', 'printf', 'cat'].includes(head.v)) return 'not one of echo, printf or cat';
  const target = (tk) => {
    if (!tk || tk.t !== 'w') return 'no file after >>';
    return samePath(tk.v, record, platform, { msysA: true }) ? null : 'the file after >> is not your record';
  };
  if (head.v === 'cat') {
    let t = null;
    let d = null;
    if (toks.length === 4 && toks[1].t === '>>' && toks[3].t === '<<') { t = toks[2]; d = toks[3].delim; } else if (toks.length === 4 && toks[1].t === '<<' && toks[2].t === '>>') { t = toks[3]; d = toks[1].delim; } else return `cat is accepted only as ${APPEND_SHAPES}`;
    const why = target(t);
    if (why) return why;
    const lines = rest.split('\n');
    let last = lines.length - 1;
    while (last >= 0 && /^[ \t\r]*$/.test(lines[last])) last -= 1;
    if (last < 0 || lines[last] !== d) return 'the heredoc must end with its closing line, and nothing after it';
    if (lines.slice(0, last + 1).filter((l) => l === d).length !== 1) return 'the heredoc delimiter line must appear exactly once, as the closing line';
    return null;
  }
  if (rest.trim()) return 'a second line is a second command';
  const n = toks.length;
  if (n < 3 || toks[n - 2].t !== '>>' || toks[n - 1].t !== 'w') return `${head.v} is accepted only as ${APPEND_SHAPES}`;
  const args = toks.slice(1, n - 2);
  if (args.some((a) => a.t !== 'w')) return 'a second redirect';
  if (head.v === 'printf' && (!args.length || args[0].v.startsWith('-'))) return 'printf with an option or no format';
  return target(toks[n - 1]);
}

// The one entry point hooks/lib/handoff-limit.mjs calls for a Bash command past the hard limit: null when the command only appends to or reads the
// worker's own `record`, or only writes the one `deliverable` its brief names; else the reason. Either path may be null (then nothing on it passes).
export function shellHandoffCheck(command, { record = null, deliverable = null } = {}, platform = process.platform) {
  void deliverable;
  return record ? appendCheck(command, record, platform) : 'no handoff record of this worker is known';
}

// --- The deliverable a brief names -------------------------------------------------------------------------
// The one file this worker is told to write: an absolute path to a detail, plan or review .md file that the brief names where it says
// the worker writes it. Default-deny: a path counts only when
//   - its file name ends in detail.md, plan.md or review.md,
//   - one sentence before it says, in one of the fixed ways below, that this worker writes or saves findings, notes, the plan, the detail
//     or the review there (write/save/put <what> to|in|into|at <path>; <what> go(es) to <path>; a "Detail file:" or "Output:" label), and
//   - no word of that sentence marks it as an input (read, evidence, earlier, based on, under review, ...), and no other mention of the same
//     file does either.
// Exactly one such file: it is the deliverable. Two or none: null. A placeholder such as <task>-detail.md is not an absolute path, so never one.
const NAME = /(?:^|[-_.])(?:detail|plan|review)\.md$/i;
const PATH_G = /(?<![A-Za-z0-9_.~\\/-])(?:[A-Za-z]:[\\/]|\/)[^\s"'`<>|*?()[\]{},;]+/g;
const INPUT_CUE = /\b(?:read|reads|reading|input|inputs|evidence|under review|to review|review of|build from|built from|based on|earlier|previous|prior|existing|reference|references|context|source|sources|see|per|from|given|attached|baseline|spec|follow|follows|following|according|implement|implements|implementing|using|use|uses|consult|check|compare|against|old|older|original|first)\b/i;
const NOUN = '(?:detail|details|detailed notes|plan|review|findings?|notes?|results?|report|output|analysis|answer|deliverable|write-?up)';
const WRITE_CUES = [
  new RegExp(`\\b(?:write|writes|save|saves|put|puts|append|store|place)\\s+(?:(?:your|the|all|a|an|my|its|this|that|full|final|longer|longer|detailed|short|full)\\s+)*${NOUN}(?:\\s+(?:file|document|doc))?(?:\\s+so far)?\\s+(?:to|in|into|at)\\s*:?\\s*$`, 'i'),
  new RegExp(`\\b${NOUN}\\s+(?:go|goes|belong|belongs)\\s+(?:to|in|into)\\s*:?\\s*$`, 'i'),
  /^\s*(?:[-*>]\s*)*\**\s*(?:the\s+)?(?:detail|output|deliverable|report|findings?)(?:\s+(?:file|path))?\s*\**\s*[:=]\s*$/i,
];
const TRIM_TAIL = /[.:;!,)\]]+$/;

export function briefDeliverable(brief, platform = process.platform) {
  try {
    const text = String(brief || '').slice(0, 200000);
    const writes = new Set();
    const inputs = new Set();
    for (const m of text.matchAll(PATH_G)) {
      const p = m[0].replace(TRIM_TAIL, '');
      if (!NAME.test(p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1))) continue;
      const key = pathKey(p, platform, true);
      if (!key) continue;
      const line = text.slice(text.lastIndexOf('\n', m.index - 1) + 1, m.index);
      const before = line.split(/[.!?;]\s+/).pop().replace(/[\s"'`(<[]+$/, '');
      if (INPUT_CUE.test(before)) { inputs.add(key); continue; }
      if (WRITE_CUES.some((re) => re.test(before))) writes.add(key);
    }
    const ok = [...writes].filter((k) => !inputs.has(k));
    if (ok.length !== 1) return null;
    for (const m of text.matchAll(PATH_G)) { // the spelling the brief used: the first one whose key is the file
      const p = m[0].replace(TRIM_TAIL, '');
      if (pathKey(p, platform, true) === ok[0]) return pathKey(p, platform, false) ? p : null;
    }
    return null;
  } catch { return null; }
}
