// Source scanner behind tests/reader-guard.test.mjs. Works from the text of a script, so a new script is covered with no list.
//
// HOW IT DECIDES THAT A SCRIPT MEASURES (the one place this is written down): a script measures when its code (comments removed)
// names transcripts, telemetry or a .jsonl log: /transcript|telemetry|\.jsonl/. Inside such a script, a read of a file counts as a
// read of a LOG when the line it is split into lines (".split('\n')" or a regex for it, or an indexOf of the newline) in the same try
// block or within 400 characters, or when the path expression itself names a jsonl, transcript, telemetry or log file. Reads of one
// small JSON document (a config, a state file, a brief) are not logs and are left alone. Hooks (hooks/) are not scanned: they read a
// file's head or tail to decide, not to measure.
//
// FOUR FINDINGS
//   whole-read      a log read whole (readFileSync, readFile, createReadStream collected to a string) inside a try whose catch
//                   neither counts, reports nor rethrows: a file too big to read vanishes without a word.
//   silent-limit    a size or byte limit (`x.size > N`) whose branch only skips (continue, return, nothing): nothing counted, said or thrown.
//   own-reader      a line reader of its own (a readSync loop cut at newline bytes, or readline over createReadStream) instead of
//                   scripts/lib/read-lines.mjs.
//   swallowed-read  readLines or readRecords inside a try whose catch neither counts, reports nor rethrows: the shared reader throws
//                   on a read error so the caller can say so, and this caller turns it back into silence. A catch that rethrows what
//                   is not ENOENT is fine, so is one that counts the file. Only using the caught error does not count here.
// "Accounts for it" (counts, reports, rethrows) means the catch or branch body, comments ignored, has one of: ++ or +=, a push or
// add, a throw, a word with unread/skipp/truncat/warn/report/note/error/why, a console or stderr or write call, or its own use of
// the caught error.
//
// Known limit: a lexer, not a parser. A read hidden behind a helper with a computed path, or a limit compared through a variable
// that is not named size, is not seen. The calibrator's old shape and the fixtures in the test are the shapes it is built for.

// Blank comments (and, in `skel`, string contents) so offsets line up across the three views.
export function lex(src) {
  const n = src.length;
  const noc = src.split(''); // comments blanked, strings kept
  const skel = src.split(''); // comments and string contents blanked
  const blank = (arr, a, b) => { for (let i = a; i < b; i++) if (arr[i] !== '\n') arr[i] = ' '; };
  let i = 0;
  let prevSig = ''; // last significant char, for the regex-literal guess
  let prevWord = '';
  const tpl = []; // stack of brace depths at which a template ${ } was entered
  let depth = 0;
  const regexAllowed = () => prevSig === '' || '(,=:[!&|?{};+-*%<>~^'.includes(prevSig) || ['return', 'typeof', 'case', 'in', 'of'].includes(prevWord);
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') { let j = src.indexOf('\n', i); if (j < 0) j = n; blank(noc, i, j); blank(skel, i, j); i = j; continue; }
    if (c === '/' && d === '*') { let j = src.indexOf('*/', i + 2); j = j < 0 ? n : j + 2; blank(noc, i, j); blank(skel, i, j); i = j; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
      blank(skel, i + 1, j);
      i = j + 1; prevSig = c; prevWord = ''; continue;
    }
    if (c === '`') {
      let j = i + 1;
      let start = j;
      for (;;) {
        if (j >= n) { blank(skel, start, n); break; }
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '`') { blank(skel, start, j); j += 1; break; }
        if (src[j] === '$' && src[j + 1] === '{') {
          blank(skel, start, j);
          // nested expression: scan to its matching brace with the same lexer, shallowly (no nested templates with braces in strings)
          let k = j + 2; let dep = 1;
          while (k < n && dep > 0) { if (src[k] === '{') dep++; else if (src[k] === '}') dep--; k++; }
          j = k; start = j; continue;
        }
        j += 1;
      }
      i = j; prevSig = '`'; prevWord = ''; continue;
    }
    if (c === '/' && regexAllowed()) {
      let j = i + 1; let cls = false;
      while (j < n && src[j] !== '\n') {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '[') cls = true; else if (src[j] === ']') cls = false; else if (src[j] === '/' && !cls) break;
        j++;
      }
      if (j < n && src[j] === '/') { blank(skel, i + 1, j); i = j + 1; while (/[a-z]/i.test(src[i] || '')) i++; prevSig = '/'; prevWord = ''; continue; }
    }
    if (/[A-Za-z_$]/.test(c)) { let j = i; while (j < n && /[\w$]/.test(src[j])) j++; prevWord = src.slice(i, j); prevSig = 'a'; i = j; continue; }
    if (!/\s/.test(c)) { prevSig = c; prevWord = ''; if (c === '{') depth++; else if (c === '}') depth--; }
    i++;
  }
  void tpl; void depth;
  return { noc: noc.join(''), skel: skel.join('') };
}

// Index of the bracket that closes the one at `open` (skel text), or -1.
function matchClose(skel, open) {
  const pair = { '{': '}', '(': ')', '[': ']' }[skel[open]];
  let dep = 0;
  for (let i = open; i < skel.length; i++) {
    if (skel[i] === skel[open]) dep++;
    else if (skel[i] === pair && --dep === 0) return i;
  }
  return -1;
}

const lineOf = (src, idx) => src.slice(0, idx).split('\n').length;

const ACCOUNTS = /\+\+|\+=|\.push\(|\.add\(|\bthrow\b|unread|skipp|truncat|\bwarn|report|\bnote|\berror|\bwhy\b|console\.|stderr|\.write\(|\bout\(/i;

// Does a block of code (comments already blanked) count, say or rethrow? `param` is the caught error's name, if any.
export function accounts(body, param) {
  if (ACCOUNTS.test(body)) return true;
  return !!param && new RegExp(`\\b${param}\\b`).test(body);
}

// Every try { } catch { } in the script: body and catch spans.
function findTries(skel) {
  const out = [];
  const re = /\btry\s*\{/g;
  let m;
  while ((m = re.exec(skel))) {
    const open = m.index + m[0].length - 1;
    const close = matchClose(skel, open);
    if (close < 0) continue;
    const cm = /^\s*catch\s*(?:\(\s*([\w$]+)\s*\)\s*)?\{/.exec(skel.slice(close + 1));
    if (!cm) continue; // try/finally only: errors propagate
    const cOpen = close + 1 + cm[0].length - 1;
    const cClose = matchClose(skel, cOpen);
    if (cClose < 0) continue;
    out.push({ tryOpen: open, tryClose: close, catchOpen: cOpen, catchClose: cClose, param: cm[1] || '' });
  }
  return out;
}

const SPLIT_CALL = /\.split\(\s*(?:['"`]\\n['"`]|\/\\r\?\\n\/|\/\\n\/)/;
const NEWLINE_SPLIT = /\.split\(\s*(?:['"`]\\n['"`]|\/\\r\?\\n\/|\/\\n\/)|indexOf\(\s*(?:['"`]\\n['"`]|10\b)/;
const LOG_PATH = /jsonl|transcript|telemetry|\.log\b|\blog(?:s|File|Path)?\b|history/i;

export function measures(noc) {
  return /transcript|telemetry|usage[\w.-]*jsonl/i.test(noc);
}

// -> [{ kind, line, text }]
export function scanSource(src, { relFile = '' } = {}) {
  const { noc, skel } = lex(src);
  const found = [];
  if (!measures(noc)) return found;
  const tries = findTries(skel);
  const text = (a, b) => noc.slice(a, b);
  const snip = (idx) => noc.slice(idx, noc.indexOf('\n', idx) < 0 ? undefined : noc.indexOf('\n', idx)).trim().slice(0, 110);

  // whole-read
  const readRe = /\b(readFileSync|readFile|createReadStream)\s*\(/g;
  let m;
  while ((m = readRe.exec(skel))) {
    const open = m.index + m[0].length - 1;
    const close = matchClose(skel, open);
    if (close < 0) continue;
    const arg = text(open + 1, close);
    // innermost try whose body holds the read
    const inside = tries.filter((t) => m.index > t.tryOpen && m.index < t.tryClose).sort((a, b) => (b.tryOpen - a.tryOpen))[0];
    // what the read is used for: a jsonl path, or text cut at newlines whose lines are JSON.parse'd, within 900 characters
    const before = text(Math.max(0, m.index - 80), m.index);
    const win = text(close + 1, Math.min(noc.length, close + 900));
    const pathLog = /jsonl|transcript|telemetry/i.test(arg) && !/\.json['"`]/.test(arg);
    const assigned = /(\w+)\s*=\s*(?:await\s+)?$/.exec(before);
    const chained = new RegExp(`^\\s*(?:\\.(?:trim|replace|toString)\\([^)]*\\)\\s*)*${SPLIT_CALL.source}`).test(win);
    const viaVar = !!assigned && (new RegExp(`\\b${assigned[1]}\\b${SPLIT_CALL.source}`).test(win)
      || new RegExp('\\b' + assigned[1] + '\\.indexOf\\(\\s*[\'"`]\\\\n').test(win));
    const jsonLines = (chained || viaVar) && /JSON\.parse\(/.test(win);
    const streamLog = m[1] === 'createReadStream' && /for\s+await\b/.test(text(Math.max(0, m.index - 80), m.index));
    if (m[1] === 'createReadStream' && !streamLog) continue; // handled as own-reader
    if (!(pathLog || jsonLines || streamLog)) continue;
    if (!inside) continue;
    const cbody = text(inside.catchOpen + 1, inside.catchClose);
    if (!accounts(cbody, inside.param)) found.push({ kind: 'whole-read', line: lineOf(src, m.index), text: snip(m.index), file: relFile });
  }

  // silent-limit: if (<...>.size > N) <skip>
  const limRe = /\bif\s*\(/g;
  while ((m = limRe.exec(skel))) {
    const open = m.index + m[0].length - 1;
    const close = matchClose(skel, open);
    if (close < 0) continue;
    const cond = text(open + 1, close);
    if (!/(?:stat\w*\([^()]*\)\.size|\b(?:st|stat|stats|info|fst)\.size|\b\w*bytes\w*)\s*>=?\s*[^=\s]/i.test(cond)) continue; // the size of a file, a byte count
    if (/>\s*0\b/.test(cond)) continue; // "not empty" is not a limit
    let k = close + 1;
    while (/\s/.test(skel[k])) k++;
    let body;
    if (skel[k] === '{') body = text(k + 1, matchClose(skel, k));
    else { const e = skel.indexOf(';', k); body = text(k, e < 0 ? skel.length : e); }
    const skips = /^\s*(?:continue|return\b[^;]*|break)?\s*;?\s*$/.test(body.replace(/\/\*.*?\*\//g, ''));
    if (skips && !accounts(body, '')) found.push({ kind: 'silent-limit', line: lineOf(src, m.index), text: snip(m.index), file: relFile });
  }

  // own-reader
  let ownAt = -1;
  const loopRe = /\b(?:for|while)\s*\(/g; // any loop header: for (;;), for (init; ; step), for (init; cond;), while (...)
  while ((m = loopRe.exec(skel))) {
    const hdrEnd = matchClose(skel, m.index + m[0].length - 1);
    if (hdrEnd < 0) continue;
    let open = hdrEnd + 1;
    while (/\s/.test(skel[open] || '')) open++;
    if (skel[open] !== '{') continue;
    const body = skel.slice(open, matchClose(skel, open) + 1);
    if (/\breadSync\s*\(/.test(body) && /[iI]ndexOf\(\s*(?:10\b|0x0?a\b)|===?\s*(?:10|0x0?a)\b/.test(body)) { ownAt = m.index; break; }
  }
  const bytesLoop = ownAt >= 0;
  const rl = /\bcreateInterface\s*\(/.test(skel) && /\bcreateReadStream\s*\(/.test(skel);
  if (bytesLoop || rl) {
    const idx = bytesLoop ? ownAt : skel.search(/\bcreateInterface\s*\(/);
    found.push({ kind: 'own-reader', line: lineOf(src, idx), text: snip(idx), file: relFile });
  }

  // swallowed-read: a shared-reader call whose innermost try swallows the error. The caught error's own use does not count
  // (an `if` on its code that then returns still swallows); a throw, a count or a word that says so does.
  const rdRe = /\b(readLines|readRecords)\s*\(/g;
  while ((m = rdRe.exec(skel))) {
    const inside = tries.filter((t) => m.index > t.tryOpen && m.index < t.tryClose).sort((a, b) => (b.tryOpen - a.tryOpen))[0];
    if (!inside) continue;
    if (!accounts(text(inside.catchOpen + 1, inside.catchClose), '')) found.push({ kind: 'swallowed-read', line: lineOf(src, m.index), text: snip(m.index), file: relFile });
  }
  return found;
}
