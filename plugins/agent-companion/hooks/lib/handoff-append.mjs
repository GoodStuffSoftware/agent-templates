// What a worker stopped at the hard context limit may still do for its handoff in a Bash command, beyond Write/Edit/Read of a handoff .md and
// plain git (hooks/lib/handoff-limit.mjs). Default-deny, strict: shellHandoffCheck says whether a command only writes or reads the worker's own
// files (its auto record and the one deliverable its brief names). briefDeliverable finds that deliverable. The shell's real quoting rules are
// parsed here; anything not recognised is refused with a reason. Platform-dependent code takes `platform` ('win32', else posix) and does its
// own path work on strings (no node:path), so the Windows rules run the same on Linux. The only disk access: briefDeliverable asks whether a folder exists.
import { existsSync } from 'node:fs';

// --- Paths ---------------------------------------------------------------------------------------------------
// A comparison key for an absolute path, or null when it is not one this code can name safely (relative, UNC, drive-relative, a `..`, a trailing
// separator or dot segment, a stream or wildcard character on Windows). win32: the drive and names are lower-cased (ASCII only: NTFS folds more,
// so a non-ASCII spelling that differs is refused), / and \ are the same, and with `msys` (a path a shell parses) `/c/x` is `C:\x`. posix: exact.
export function pathKey(spec, platform, msys = false) {
  if (typeof spec !== 'string' || !spec || spec.length > 1000 || /[\u0000-\u001f]/.test(spec)) return null;
  const low = (x) => x.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
  if (platform === 'win32') {
    let m = /^([A-Za-z]):[\\/]+([\s\S]*)$/.exec(spec);
    if (!m && msys) m = /^\/([A-Za-z])(?:\/+([\s\S]*))?$/.exec(spec);
    if (!m) return null;
    const segs = String(m[2] === undefined ? '' : m[2]).split(/[\\/]+/);
    if (['', '.'].includes(segs[segs.length - 1])) return null;
    const out = [];
    for (const s of segs) {
      if (s === '.') continue;
      if (s === '..' || /[:*?"<>|]/.test(s)) return null;
      out.push(low(s));
    }
    return out.length ? `${low(m[1])}:\\${out.join('\\')}` : null;
  }
  if (spec[0] !== '/') return null;
  const segs = spec.split('/');
  if (['', '.'].includes(segs[segs.length - 1]) || segs.includes('..')) return null;
  const out = segs.filter((s) => s !== '' && s !== '.');
  return out.length ? `/${out.join('/')}` : null;
}

// Are two paths the same file? `msysA` / `msysB`: that side was parsed by a shell (so /c/x counts).
export function samePath(a, b, platform, { msysA = false, msysB = false } = {}) {
  const ka = pathKey(a, platform, msysA);
  return ka !== null && ka === pathKey(b, platform, msysB);
}

// --- The tokenizer: a command becomes statements --------------------------------------------------------------
// statement = { cmds: [command joined by |], sep: ';' | '&&' (what came before it), asg: true for NAME=value }
// command = { words: [{ v, q (quoted), x (had a $F), u (leading unquoted literal chars), n }], redir: { op, file } | null, doc: heredoc opened }
class Why extends Error {}
const no = (why) => { throw new Why(why); };
const BARE = /^[A-Za-z0-9_.,:@%+=/-]$/; // all a word outside quotes may hold; non-ASCII text is literal in a shell
const WHY = {
  '`': 'a backtick', '(': '( ) (subshell)', ')': '( ) (subshell)', '{': '{ } (brace expansion or group)', '}': '{ } (brace expansion or group)',
  '*': 'a wildcard', '?': 'a wildcard', '[': 'a wildcard', ']': 'a wildcard', '~': '~ (home expansion)', '#': '# (a comment)', '!': '! outside quotes',
  '\r': 'a carriage return (use plain line ends)',
  '\\': 'a backslash outside quotes (quote the path or use /)',
};
const NO_VAR = '$ here: only $F or ${F}, a one-letter variable set earlier in the command';
const VAR = /^\$(?:([A-Za-z])(?![A-Za-z0-9_])|\{([A-Za-z])\})/;
const HEREDOC = /<<[ \t]*(["'])([A-Za-z_][A-Za-z0-9_]*)\1/y;
const VALUE = /^[^\s'"*?[\]{}~$`!()<>|&;#]+$/; // what a variable may hold: no blank, quote, glob or shell character
const MAX_COMMAND = 60000;

function tokenize(s) {
  const vars = {};
  const stmts = [];
  const blank = () => ({ words: [], redir: null, doc: false });
  let cur = { cmds: [], sep: ';' };
  let cmd = blank();
  let w = null;
  let want = null; // the op of a redirect whose file word is still to come
  let pend = null; // delimiter of a heredoc whose body starts after this line
  let dangling = false;
  const lit = (str, quoted) => {
    w = w || { v: '', q: false, x: false, u: 0, n: false };
    w.v += str;
    w.n = true;
    if (quoted) w.q = true;
  };
  const expand = (i) => {
    const m = VAR.exec(s.slice(i, i + 5));
    if (!m) no(NO_VAR);
    const name = m[1] || m[2];
    if (!(name in vars)) no(`$${name} was not assigned earlier in this command`);
    lit(vars[name], false);
    w.x = true;
    return i + m[0].length - 1;
  };
  const endWord = () => {
    if (!w) return;
    if (want) { cmd.redir = { op: want, file: w }; want = null; } else cmd.words.push(w);
    w = null;
  };
  const isAsg = () => cur.cmds.length === 1 && !cmd.redir && !cmd.doc && cmd.words.length === 1 && cmd.words[0].u >= 2 && /^[A-Za-z]=/.test(cmd.words[0].v);
  const end = (kind) => { // kind: '|', ';', '&&', '\n' or 'eof'
    endWord();
    if (want) no('a redirect with no file after it');
    if (!cmd.words.length && !cmd.redir) {
      if (kind === '\n' || (kind === 'eof' && !dangling && !cur.cmds.length)) return;
      no(kind === 'eof' ? 'the command ends after && or |' : `an empty command before ${kind}`);
    }
    cur.cmds.push(cmd);
    if (kind !== '|') {
      if (isAsg()) {
        const [name, value] = [cmd.words[0].v[0], cmd.words[0].v.slice(2)];
        if (cur.sep === '&&') no('an assignment after && (it might be skipped; put it first or after ;)');
        if (!VALUE.test(value)) no('a variable value with a blank, quote, glob or shell character (a plain literal only)');
        vars[name] = value;
        cur.asg = true;
      }
      stmts.push(cur);
      cur = { cmds: [], sep: kind === '&&' ? '&&' : ';' };
    }
    cmd = blank();
    dangling = kind === '&&' || kind === '|';
  };
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) no('an unterminated quote');
      lit(s.slice(i + 1, j), true);
      i = j;
    } else if (c === '"') {
      lit('', true);
      let j = i + 1;
      for (; j < s.length && s[j] !== '"'; j += 1) {
        const d = s[j];
        if (d === '`') no('a backtick inside double quotes (use single quotes)');
        if (d === '$') { j = expand(j); continue; }
        if (d === '\\') { // inside "...": a backslash escapes only $ ` " \ and a newline; before anything else it stays
          if ('$`"\\'.includes(s[j + 1] || '\u0000')) { w.v += s[j + 1]; j += 1; continue; }
          if (s[j + 1] === '\n') no('a backslash before a newline');
        }
        w.v += d;
      }
      if (j >= s.length) no('an unterminated quote');
      i = j;
    } else if (c === ' ' || c === '\t') endWord();
    else if (c === '\n') {
      end('\n');
      if (pend) { // the heredoc body: up to the first line that is exactly the delimiter; what follows is commands again
        const lines = s.slice(i + 1).split('\n');
        const k = lines.indexOf(pend);
        if (k < 0) no(`the heredoc needs a closing line holding only ${pend}`);
        i += lines.slice(0, k + 1).join('\n').length;
        pend = null;
      }
    } else if (c === ';') end(';');
    else if (c === '&') {
      if (s[i + 1] !== '&') no('a lone & (background job or &> redirect)');
      end('&&');
      i += 1;
    } else if (c === '|') {
      if ('|&'.includes(s[i + 1] || ' ')) no('|| and |& are not allowed (use ; or &&)');
      end('|');
    } else if (c === '>') {
      if (w) no('a redirect glued to the word before it (put a space before >)');
      if (want || cmd.redir) no('a second redirect');
      const op = s[i + 1] === '>' ? '>>' : '>';
      i += op.length - 1;
      if (/[&|<>(]/.test(s[i + 1] || '')) no('a redirect form other than > and >>');
      want = op;
    } else if (c === '<') {
      HEREDOC.lastIndex = i;
      const m = !w && !pend ? HEREDOC.exec(s) : null;
      if (!m) no("< only as <<'EOF': one heredoc per line, a quoted delimiter (no <, <<<, <<-)");
      const nx = s[i + m[0].length] || '\n';
      if (!' \t\n;&'.includes(nx)) no(nx === '\r' ? WHY['\r'] : 'text glued to the heredoc delimiter (put a space after it)');
      pend = m[2];
      cmd.doc = true;
      i += m[0].length - 1;
    } else if (c === '$') i = expand(i);
    else if (BARE.test(c) || c.charCodeAt(0) > 127) { const n = w ? w.n : false; lit(c, false); w.n = n; if (!n) w.u += 1; } else no(WHY[c] || `the character ${JSON.stringify(c)}`);
  }
  end('eof');
  if (pend) no('the heredoc is never opened with a newline and a body');
  return stmts;
}

// --- One table per command -----------------------------------------------------------------------------------
// opt: a word that is an option; val: an option with a value word; pre: words before the file (sed script, grep pattern); file: one own file.
const D = /^\d+$/;
const CMDS = {
  echo: { text: true, opt: /^-[neE]+$/ },
  printf: { text: true },
  cat: { file: true },
  tail: { opt: /^-\d+$/, val: { '-n': /^\+?\d+$/, '-c': D }, cnt: [0, 1], file: true },
  wc: { opt: /^-[lcw]+$/, file: true },
  sed: { opt: /^-n$/, need: '-n', pre: [/^(?:\d+|\d+,(?:\d+|\$))p$/], file: true },
  grep: { opt: /^-(?=.)[nicEFo]*(?:[ABC]\d+)?$/, val: { '-A': D, '-B': D, '-C': D }, pre: [/^[^-]/], file: true },
  ls: { opt: /^-(?:l|la)$/, file: true },
};
const FILTERS = { // after a reader and a pipe; none takes a file, each takes exactly one count option
  cut: { opt: /^-c[0-9,-]+$/, val: { '-c': /^[0-9,-]+$/ }, cnt: [1, 1] },
  head: { opt: /^-\d+$/, val: { '-n': D }, cnt: [1, 1] },
  tail: { opt: /^-\d+$/, val: { '-n': D }, cnt: [1, 1] },
};
export const WRITE_SHAPES = "echo or printf with literal text, then >> <file> (or > <deliverable>); or cat >> <file> <<'EOF' with the closing EOF on its own line";

// Checks a command's words against its table entry; returns the file words.
function args(name, spec, ws) {
  let i = 0;
  const opts = [];
  if (spec.text) { // echo: leading -n -e -E; printf: a format first
    while (spec.opt && i < ws.length && spec.opt.test(ws[i].v)) i += 1;
    const f = i < ws.length ? ws[i].v : null;
    if (name === 'printf' ? f === null || f.startsWith('-') : /^-[-A-Za-z]\S*$/.test(f || '')) no(`${name} with an option other than the allowed ones (echo -n -e -E; printf none, the format comes first)`);
    return [];
  }
  for (; i < ws.length && ws[i].v.startsWith('-'); i += 1) {
    const a = ws[i].v;
    const re = spec.val && spec.val[a];
    if (spec.opt && spec.opt.test(a)) opts.push(a);
    else if (re && ws[i + 1] && re.test(ws[i + 1].v)) { opts.push(a); i += 1; } else no(`${name}: the option ${a} is not allowed (some options write files or run programs)`);
  }
  const rest = ws.slice(i).map((x) => x.v);
  const pre = spec.pre || [];
  if (spec.need && !opts.includes(spec.need)) no(`${name} needs ${spec.need}`);
  if (spec.cnt && (opts.length < spec.cnt[0] || opts.length > spec.cnt[1])) no(`${name} takes one count option, no more (behind a pipe exactly one: -N, -n N, cut -c list)`);
  if (rest.length !== pre.length + (spec.file ? 1 : 0) || pre.some((re, k) => !re.test(rest[k]))) no(`${name}: wrong shape after the options (exactly ${pre.length ? 'one script or pattern and ' : ''}one file)`);
  return rest.slice(pre.length);
}

const nameOf = (c) => { const h = c.words[0]; return h && !h.q && !h.x ? h.v : null; };

// Judges one statement alone; true when it writes or reads an own file.
function judge(st, own, platform) {
  if (st.asg) return false;
  const [first, ...more] = st.cmds;
  const name = nameOf(first);
  const spec = Object.hasOwn(CMDS, name) ? CMDS[name] : null;
  const h = first.words[0];
  if (!spec) no(h && /^[A-Za-z_][A-Za-z0-9_]*=/.test(h.v) ? 'an assignment other than a lone one-letter F="literal", or one in front of a command' : `${h ? h.v : 'a redirect'} is not a command allowed here (echo, printf, cat, tail, wc, sed -n, grep, ls on your own files)`);
  const m = { msysA: true, msysB: true }; // the command and the brief may both spell C:\x as /c/x
  const which = (v) => (samePath(v, own.record, platform, m) ? 'record' : samePath(v, own.deliverable, platform, m) ? 'deliverable' : null);
  if (first.redir || first.doc) {
    if (more.length) no('a pipe after a write');
    const shape = name === 'cat' ? first.doc && first.redir && first.words.length === 1 : spec.text && first.redir && !first.doc;
    if (!shape) no(`${name} with a redirect or heredoc is not a write form. A write is ${WRITE_SHAPES}`);
    if (spec.text) args(name, spec, first.words.slice(1));
    const k = which(first.redir.file.v);
    if (!k) no('the file written is neither your handoff record nor the deliverable your brief names');
    if (k === 'record' && first.redir.op !== '>>') no('the record is only appended to (>>), never overwritten (>)');
    return true;
  }
  const files = args(name, spec, first.words.slice(1));
  if (spec.text) { if (more.length) no(`a pipe after ${name}`); return false; }
  if (!which(files[0])) no('the file is neither your handoff record nor the deliverable your brief names');
  for (const f of more) {
    const fname = nameOf(f);
    if (!Object.hasOwn(FILTERS, fname) || f.redir || f.doc) no('after a pipe only cut -c, head -N and tail -N, with no file, are allowed');
    args(fname, FILTERS[fname], f.words.slice(1));
  }
  return true;
}

// The one entry point hooks/lib/handoff-limit.mjs calls for a Bash command past the hard limit: null when every statement of the command is
// one of the accepted forms and at least one writes or reads the worker's own `record` or its `deliverable`; else the reason. Either may be null.
export function shellHandoffCheck(command, { record = null, deliverable = null } = {}, platform = process.platform) {
  try {
    if (typeof command !== 'string' || !command.trim()) return 'an empty command';
    if (command.length > MAX_COMMAND) return 'the command is too long';
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(command)) return 'a control character in the command (only tab, newline and, in a heredoc body, CR)';
    if (!record && !deliverable) return 'no handoff record of this worker is known';
    let touched = false;
    for (const st of tokenize(command)) touched = judge(st, { record, deliverable }, platform) || touched;
    return touched ? null : 'the command writes or reads none of your own files; name your handoff record or deliverable';
  } catch (e) { return e instanceof Why ? e.message : 'the command could not be parsed'; }
}

// --- The deliverable a brief names -------------------------------------------------------------------------
// The one file this worker is told to write: an absolute path to a .md file that the brief names where it says the worker writes it.
// Default-deny: a path counts only when
//   - its file name holds detail, plan, review, findings or design as a whole word and ends in .md (REVIEW-s45.md, x-plan-2026-12-16.md);
//     a sentence that calls it the one output file (ONLY_OUTPUT) takes any .md name but a repo document (REPO_DOC),
//   - one sentence before it says, in one of the fixed ways below, that this worker writes or saves findings, notes, the plan, the detail
//     or the review there (write/save/put <what> to|in|into|at <path>; <what> go(es) to <path>; produce ... at|as <path>; revise the design
//     in <path>; a "Detail file:", "Output:" or "Full notes:" label; "Plan file:", "Review file:", "Detail:" and "Findings:" label inputs
//     as often, so they count only after "your only output file is the plan"), or the path opens a line or list item under an OUTPUT or
//     DELIVERABLES heading, and
//   - no word of that sentence marks it as an input (read, evidence, earlier, based on, under review, ...), and no other mention of the same
//     file does either.
// Exactly one such file: it is the deliverable. Two: null. A placeholder such as <task>-detail.md is not an absolute path, so never one.
// None: a direct order names it whatever its name ("Append a Stage B section to <path>", "update <path>"; DIRECT_CUES), even when the brief also
// lists it as reading. So does "update the handoff file" for the one handoff file the brief says to carry on from. Both keep the other exclusions.
const NAME = /(?:^|[^A-Za-z0-9])(?:detail|plan|review|findings|design)(?:[^A-Za-z0-9].*)?\.md$/i;
const REPO_DOC = /^(?:readme|changelog|claude|agents|skill|decisions|backlog|todo|memory)\.md$/i;
export const ONLY_OUTPUT = [
  /\b(?:only|one|single)\s+output(?:\s+file)?\s+is\s*:?\s*(?:(?:the|a)\s+(?:plan|review|detail|design)\s+file)?$/i, // "Your one output file is <path>"
  /\boutput\s+file\s+is\s*:?$/i,
  /\boutput\s+(?:exactly\s+)?one\s+file\s*[,:]?$/i, // "Output one file, <path>"
  /\bproduce\b[^.!?\n]*\bas\s+a\s+markdown\s+file\s+at$/i,
];
const DECLARED = /\b(?:only|one|single)\s+output(?:\s+file)?\s+is\s+(?:the|a)\s+(plan|review|detail)\b/i; // then "PLAN FILE: <path>" names it
const HEADING = /^\s*(?:#{1,6}\s*|\*\*\s*)?(?:outputs?|deliverables?|deliver)\s*(?:\*\*)?\s*:?\s*$/i;
const ITEM = /^\s*(?:(?:\d{1,2}[.)]|[-*])\s|\s{2,}\S|$)/; // a list item, its indented continuation, or a blank line
const LEAD = /^\s*(?:(?:\d{1,2}[.)]|[-*])\s+)?[\`"'*]*$/; // all that may stand before a path that opens its line
const ALIAS = /(?:^|[\s(,;])([A-Z][A-Za-z]{0,3})[ \t]*=[ \t]*[\`"']?((?:[A-Za-z]:[\\/]|\/)[^\s"'\`<>|*?()[\]{},;]+)/g; // "W = C:\x\y", then W\notes.md

// Does the path at `at` open a line, or a list item, under an OUTPUT or DELIVERABLES heading?
export function underOutputHeading(text, at) {
  const start = text.lastIndexOf('\n', at - 1) + 1;
  if (!LEAD.test(text.slice(start, at))) return false;
  const above = text.slice(Math.max(0, start - 4000), start).split('\n').slice(0, -1);
  for (let i = above.length - 1; i >= 0; i--) {
    const line = above[i].replace(/\r$/, '');
    if (HEADING.test(line)) return true;
    if (!ITEM.test(line)) return false;
  }
  return false;
}
const PATH_G = /(?<![A-Za-z0-9_.~\\/-])(?:[A-Za-z]:[\\/]|\/)[^\s"'`<>|*?()[\]{},;]+/g;
export const INPUT_CUE = /\b(?:read|reads|reading|input|inputs|evidence|under review|to review|review of|build from|built from|based on|earlier|previous|prior|existing|reference|references|context|source|sources|see|per|from|given|attached|baseline|spec|follow|follows|following|according|implement|implements|implementing|using|use|uses|consult|check|compare|against|old|older|original|first)\b/i;
// Words right after the path that make it an input: "<path> (the plan you work from)".
export const INPUT_AFTER = /^[^\n.!?]{0,60}?\b(?:(?:you|to)\s+(?:work|build|start|read|copy)\s+from|work(?:ing)?\s+from|is\s+(?:the|your)\s+input|your\s+input|for\s+reference|read\s+(?:it|this|that)\s+first)\b/i;
// Never a deliverable, whatever the brief says: commands, agents and hooks under .claude, and settings files.
const FORBIDDEN = /[\\/]\.claude[\\/](?:commands|agents|hooks)[\\/]|[\\/]settings(?:\.local)?\.[A-Za-z0-9]+$/i;
export const NOT = /n't\b|\b(?:not|never)\b/i; // a negation in the sentence before the path: it is no instruction to write
export const NOT_AFTER = /^[\s()"'*]*(?:(?:is|are|was|were)\s+not\b|(?:isn|aren|wasn|weren)'t\b|not\s+(?:wanted|needed|required)\b|no need\b)/i; // "Write it to <path> is NOT wanted": a negation right after the path
const NOUN = '(?:it|detail|details|detailed notes|plan|review|findings?|notes?|results?|report|output|analysis|answer|deliverable|write-?up|list)';
export const WRITE_CUES = [
  new RegExp(`\\b(?:write|writes|save|saves|put|puts|append|store|place)\\s+(?:(?:your|the|all|a|an|my|its|this|that|full|final|longer|detailed|short)\\s+)*${NOUN}(?:\\s+(?:file|document|doc))?(?:\\s+so far)?(?:\\s*,[^,]{0,40},)?\\s+(?:to|in|into|at)\\s*:?\\s*$`, 'i'),
  /\b(?:revise|rewrite)\s+the\s+(?:[\w-]+\s+){0,2}(?:design|plan|review)\s+in$/i, // "revise the design in <path>"
  new RegExp(`\\b${NOUN}\\s+(?:go|goes|belong|belongs)\\s+(?:to|in|into)\\s*:?\\s*$`, 'i'),
  /^\s*(?:[-*>]\s*)*\**\s*(?:the\s+)?(?:detail\s+(?:file|path)|(?:output|report|deliverable)(?:\s+(?:file|path))?|(?:full|longer)\s+(?:notes|findings))\s*\**\s*[:=]\s*$/i, // a label that names the output; Plan file, Review file, Detail and Findings label inputs as often
  /\b(?:write|save|create)\s*$/i, // "Write <path>": the verb straight before the path
  // "Produce the review at <path>": the word right before at/as is what gets produced, so "the gaps listed at <path>" is not one.
  new RegExp(`\\bproduce\\b[^.!?\\n]*\\b(?:${NOUN}|summary|patch)(?:\\s+(?:file|document|doc))?\\s+(?:at|as)\\s*:?\\s*$`, 'i'),
  /\b(?:output|deliverable|report)\s+(?:is|will be|=)\s+(?:the\s+)?(?:(?:plan|detail|review)\s+)?(?:file)?$/i,
  new RegExp(`\\b(?:write|save|put)\\b.*\\band\\s+(?:(?:the|your|a)\\s+)?${NOUN}\\s+(?:to|in|into|at)\\s*$`, 'i'), // "Write A to x and the plan to <path>"
];
export const ORDER = '(?:^\\s*(?:(?:\\d{1,2}[.)]|[-*>#])\\s*)*\\**\\s*|[:,(]\\s*|\\b(?:and|then|also|please|finally)\\s+|\\b(?:when\\s+(?:done|finished)|before\\s+returning)\\s+|\\byou\\s+(?:(?:must|should|will|may|can|also|then)\\s+)?)';
const WHAT = '(?:(?:a|an|the|your|my|its|this|that|all|one|short|new|final|full|detailed)\\s+)*(?:(?:"[^"\\n]{1,40}"|[\\w-]{1,20})\\s+){0,3}(?:section|entry|line|row|notes?|results?|findings?|report|summary|status|outcome|log|details?|it|answer|write-?up|list|table)(?:\\s+(?:file|document))?';
// The imperative only: "the script writes its log to <path>" describes code, "append your results to <path>" orders the worker.
const DIRECT_CUES = [
  new RegExp(`${ORDER}(?:write|append|add|record|save|put)\\s+${WHAT}\\s+(?:to|in|into|at|under)\\s*:?(?:\\s*the)?(?:\\s*file)?$`, 'i'),
  new RegExp(`${ORDER}(?:update|append\\s+to|write\\s+to)(?:\\s+(?:the|your)(?:\\s+[\\w-]{1,20}(?=\\s+file))?)?(?:\\s+file)?$`, 'i'),
];
const OTHER_WORKER = /\b(?:another|other|sibling|last)\s+(?:worker|agent|task|job|leg|session)\b/i;
const HANDOFF_ORDER = new RegExp(`${ORDER}(?:update|append\\s+to)\\s+(?:the|your)\\s+hand-?off(?:\\s+file)?\\b`, 'i');
const CARRY_ON = /\b(?:carry on|continue|resume|pick up)\b/i;
// An order joined on with "and" or a comma counts only when its sentence itself opens as an order: "check that the tool can open and write to <path>" describes.
const JOINED = /^(?:,|and\b)/i;
const OPENS_ORDER = /^[\s*>#-]*(?:(?:\d{1,2}[.)])\s*)?\**\s*(?:(?:[a-z]+ly|now|always)[\s,]+)?(?:write|append|add|record|save|put|update|read|review|fix|do|run|commit|push|finish|complete|research|investigate|analy[sz]e|compare|audit|implement|build|make|check|verify|test|confirm|keep|then|also|please|you)\b/i;
const OPENS_WHEN = /^[\s*>#-]*(?:(?:\d{1,2}[.)])\s*)?\**\s*(?:when|after|before|once|finally|if)\b/i;
const HEDGED = /\b(?:can|could|may|might|would|whether|if)\b/i;
export function joinedOrderOk(before, order) {
  if (!JOINED.test(order)) return true;
  if (OPENS_WHEN.test(before)) return true;
  return OPENS_ORDER.test(before) && !HEDGED.test(before.slice(0, before.lastIndexOf(order)));
}
// Text a brief only quotes or describes is never an order: a code fence, a blockquote, an example, or a list under a negating or example lead-in.
const EXAMPLE = /\b(?:for example|for instance|such as|example|avoid)\b|\be\.g\./i;
const FENCE = /^\s*(?:```|~~~)/;
export function quotedOrExample(text) {
  const lines = text.split('\n');
  const starts = [];
  const skip = [];
  let fence = false;
  let at = 0;
  for (let i = 0; i < lines.length; i++) {
    starts.push(at);
    at += lines[i].length + 1;
    const mark = FENCE.test(lines[i]);
    skip.push(mark || fence || /^\s*>/.test(lines[i]));
    if (mark) fence = !fence;
  }
  // The line that introduces line i: the nearest line above that is no list item, when line i is an item or follows a line ending in ":".
  const leadOf = (i) => {
    let j = i - 1;
    if (!/^\s*(?:\d{1,2}[.)]|[-*])\s/.test(lines[i])) {
      while (j >= 0 && !lines[j].trim()) j--;
      return j >= 0 && /:\s*\r?$/.test(lines[j]) ? lines[j] : '';
    }
    while (j >= 0 && i - j < 60 && ITEM.test(lines[j].replace(/\r$/, ''))) j--;
    return j >= 0 ? lines[j] : '';
  };
  return (index) => {
    let i = starts.length - 1;
    while (i > 0 && starts[i] > index) i--;
    if (skip[i]) return true;
    const lead = leadOf(i);
    return NOT.test(lead) || EXAMPLE.test(lead);
  };
}
const TRIM_TAIL = /[.:;!,)\]]+$/;
const REL = /(?<![A-Za-z0-9_.~\\/<>-])(?:[A-Za-z0-9_.-]+[\\/])*[A-Za-z0-9_.-]*[A-Za-z0-9_]\.md(?![A-Za-z0-9_])/g;
const WHERE = /^\s*(?:in|into|under|inside|next to|beside|alongside)\s/i; // "REVIEW-a.md in that folder"

// With a third argument `{ cwd, exists }` (exists defaults to fs.existsSync) a relative name is read too: one with a folder part is tried against cwd,
// then each parent up to and including the folder that holds .git (file or folder), nearest first (no .git: cwd only, and see ownFolder); a bare one joins the one
// absolute folder its own sentence or the sentence directly before names (a path to a file there counts as its folder only when the name is followed by "in|next to ..."). Either way the folder must exist. Without it, only absolute paths count.
export function briefDeliverable(brief, platform = process.platform, opts = null) {
  try {
    const text = String(brief || '').slice(0, 200000);
    const win = platform === 'win32';
    const { cwd = null, exists = existsSync } = opts || {};
    const quoted = quotedOrExample(text);
    const cuts = [0]; // sentence starts
    for (const m of text.matchAll(/[.!?](?=\s)|\n/g)) cuts.push(m.index + 1);
    const folderNear = (at, cue) => { // the one absolute folder named in the sentence holding `at` and the one before it
      const k = cuts.findLastIndex((c) => c <= at);
      const found = new Map();
      for (const f of text.slice(cuts[Math.max(k - 1, 0)], cuts[k + 1] ?? text.length).matchAll(PATH_G)) {
        let p = f[0].replace(TRIM_TAIL, '').replace(/[\\/]+$/, '');
        if (/\.[A-Za-z0-9]+$/.test(p)) { if (!cue) continue; p = p.replace(/[\\/][^\\/]*$/, ''); }
        if (pathKey(p, platform, true)) found.set(pathKey(p, platform, true), p);
      }
      return found.size === 1 ? [...found.values()][0] : null;
    };
    let roots = null; // cwd, then its parents up to the one holding .git
    const cwdRoots = () => {
      if (roots) return roots;
      const c = cwd && pathKey(cwd, platform) ? (win ? cwd.replace(/\\/g, '/') : cwd).replace(/\/+$/, '') : null;
      const list = [];
      for (let cur = c; cur && list.length < 40;) {
        list.push(cur);
        if (exists(cur + '/.git')) return (roots = list);
        const up = cur.replace(/\/[^/]*$/, '');
        cur = up !== cur && pathKey(up, platform) ? up : null;
      }
      return (roots = c ? [c] : []); // no .git found: the worker's own folder only
    };
    // No .git anywhere above, so no parent can be tried: a path whose folders (two or more) are the last folders of the worker's own folder means
    // that folder. Not when the brief also writes those folder names inside a different absolute path: then it may mean the other one.
    const ownFolder = (dir) => {
      const [own, ...more] = cwdRoots();
      if (!own || more.length || !dir.includes('/') || !exists(own) || exists(own + '/.git')) return null;
      const fold = (s) => (win ? s.toLowerCase() : s);
      const tail = fold(`/${dir}/`);
      if (!fold(`${own}/`).endsWith(tail)) return null;
      for (const f of text.matchAll(PATH_G)) {
        const p = `${f[0].replace(TRIM_TAIL, '').replace(/\\+/g, '/').replace(/\/+$/, '')}/`;
        for (let i = fold(p).indexOf(tail); i >= 0; i = fold(p).indexOf(tail, i + 1)) {
          if (pathKey(p.slice(0, i + tail.length - 1), platform, true) !== pathKey(own, platform, true)) return null;
        }
      }
      return own;
    };
    const aliases = new Map(); // "W" -> the one folder the brief says it stands for, or null when it says two
    for (const m of text.matchAll(ALIAS)) {
      const dir = m[2].replace(TRIM_TAIL, '').replace(/[\\/]+$/, '');
      aliases.set(m[1], aliases.has(m[1]) && aliases.get(m[1]) !== dir ? null : dir);
    }
    const declared = DECLARED.exec(text);
    const label = declared && new RegExp(`^\\s*(?:[-*>]\\s*)*\\**\\s*${declared[1]}\\s+file\\s*\\**\\s*:$`, 'i');
    const writes = new Map(); // key -> { spelling, ids }
    const inputs = new Set();
    const direct = new Map(); // key -> path the brief orders this worker to write
    const carried = new Map(); // key -> handoff file the brief says to carry on from
    for (const m of [...text.matchAll(PATH_G), ...(opts ? text.matchAll(REL) : [])]) {
      let p = m[0].replace(TRIM_TAIL, '');
      const at = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
      const named = NAME.test(p.slice(at + 1));
      if (!named && (!/\.md$/i.test(p) || REPO_DOC.test(p.slice(at + 1)))) continue;
      const end = m.index + p.length;
      const alias = /^([A-Z][A-Za-z]{0,3})[\\/]/.exec(p);
      if (alias && aliases.get(alias[1])) p = aliases.get(alias[1]) + p.slice(alias[1].length);
      const rel = !/^(?:[A-Za-z]:|[\\/])/.test(p);
      let full = rel ? null : (win ? p.replace(/^\/([A-Za-z])(?=\/|$)/, (_, d) => `${d.toUpperCase()}:`) : p); // /c/x is C:/x, the spelling every tool takes
      if (rel) {
        const q = win ? p.replace(/\\/g, '/') : p;
        const cut = q.lastIndexOf('/');
        const dirs = cut < 0 ? [folderNear(m.index, WHERE.test(text.slice(end, end + 40)))] : cwdRoots().map((r) => `${r}/${q.slice(0, cut)}`);
        const dir = dirs.find((d) => d && exists(d)) ?? (cut < 0 ? null : ownFolder(q.slice(0, cut)));
        if (dir) full = `${dir}/${q.slice(cut + 1)}`;
      }
      const key = full && pathKey(full, platform, true);
      const ids = rel ? [`name:${p.slice(p.lastIndexOf('/') + 1).split('\\').pop().toLowerCase()}`, key] : [key];
      const line = text.slice(text.lastIndexOf('\n', m.index - 1) + 1, m.index);
      const before = line.split(/[.!?;]\s+/).pop().replace(/[\s"'`(<[]+$/, '');
      const base = full ? full.split(/[\\/]/).pop() : '';
      if (key && !FORBIDDEN.test(full) && !REPO_DOC.test(base) && !NOT.test(before) && !NOT_AFTER.test(text.slice(end, end + 60))) {
        const order = DIRECT_CUES.map((re) => re.exec(before)).find(Boolean);
        // the whole line up to the order, before the sentence split: "e.g. update <path>"
        const lead = order ? line.slice(0, Math.max(0, line.lastIndexOf(order[0]))) : '';
        if (order && !INPUT_CUE.test(order[0]) && !OTHER_WORKER.test(before) && !EXAMPLE.test(lead) && joinedOrderOk(before, order[0]) && !quoted(m.index)) direct.set(key, full);
        if (/hand-?off/i.test(base) && CARRY_ON.test(text.slice(end, end + 300).split(/[.!?](?=\s)|\n/)[0])) carried.set(key, full);
      }
      if (INPUT_CUE.test(before) || NOT.test(before) || NOT_AFTER.test(text.slice(end, end + 60)) || INPUT_AFTER.test(text.slice(end, end + 90))) ids.forEach((i) => i && inputs.add(i));
      else if (key && !writes.has(key) && !FORBIDDEN.test(full) && (ONLY_OUTPUT.some((re) => re.test(before))
        || (named && (WRITE_CUES.some((re) => re.test(before)) || label?.test(before) || underOutputHeading(text, m.index))))) writes.set(key, { full, ids });
    }
    const ok = [...writes.values()].filter((w) => !w.ids.some((i) => i && inputs.has(i)));
    if (ok.length) return ok.length === 1 ? ok[0].full : null;
    const only = (m) => (m.size === 1 ? [...m.values()][0] : null);
    if (direct.size) return only(direct);
    let offset = 0;
    const ordered = text.split('\n').some((l) => {
      const start = offset;
      offset += l.length + 1;
      return !quoted(start) && l.split(/(?<=[.!?;])\s/).some((s) => {
        const found = HANDOFF_ORDER.exec(s);
        return found && !NOT.test(s.slice(0, found.index + 40)) && !EXAMPLE.test(s.slice(0, found.index)) && joinedOrderOk(s, found[0]);
      });
    });
    return ordered ? only(carried) : null;
  } catch { return null; }
}

// The one call every hook makes (0.36.23): the deliverable for this hook payload, found against the worker's own folder (payload.cwd). Worked out
// at most once per payload and brief, so the warning, the notice, the refusal and the end row read the same path; any error is no answer (null).
const PAYLOAD_MEMO = new WeakMap();
export function payloadDeliverable(payload, brief, platform = process.platform) {
  try {
    if (!payload || typeof payload !== 'object') return null;
    const memo = PAYLOAD_MEMO.get(payload);
    if (memo && memo.brief === brief && memo.platform === platform) return memo.path;
    const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : null;
    const path = briefDeliverable(brief, platform, { cwd }) || null;
    PAYLOAD_MEMO.set(payload, { brief, platform, path });
    return path;
  } catch { return null; }
}
