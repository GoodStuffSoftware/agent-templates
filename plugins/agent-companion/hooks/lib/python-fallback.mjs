// A note for the agent when the python_stdin_guard rewrite (hooks/lib/python-stdin.mjs) turns an empty `python3 -` heredoc into
// `python3 -c ''`. The empty program succeeds, so a `|| <fallback>` after it never runs. After `|| echo ...`, `|| true` or `|| :`
// that is what the writer wanted (a probe); after real work the work is skipped in silence. This module only reads: it takes the
// command as written and the rewritten text, finds the rewritten spots, and says whether any is followed by a `||` part that does
// more than echo / printf / true / `:`. It never changes the rewrite itself. Fail-quiet: any doubt returns false (no note).

export const PY_FALLBACK_NOTE = "Note: your Python program was empty, so the part after `||` did not run.";

const SIMPLE_OK = new Set(['echo', 'printf', 'true', ':']);
const WS = (c) => c === ' ' || c === '\t' || c === '\r';

/** Where the rewrite replaced `-` by `-c ''`: [{ start, end }] in the original text, or null when the two texts do not fit. */
function rewriteSpots(orig, out) {
  const spots = [];
  let p = 0, q = 0;
  while (p < orig.length) {
    if (orig[p] === '-' && out.startsWith("-c ''", q) && !orig.startsWith("-c ''", p)) {
      spots.push({ start: p, end: p + 1 });
      p += 1; q += 5; continue;
    }
    if (orig[p] !== out[q]) return null;
    p++; q++;
  }
  return q === out.length ? spots : null;
}

// One word from i (quotes honoured). Stops at white space, a newline or an unquoted operator character. dyn: a command
// substitution in it (that runs something).
function readWord(s, i) {
  let text = '', dyn = false;
  while (i < s.length) {
    const c = s[i];
    if (WS(c) || c === '\n' || c === ';' || c === '&' || c === '|' || c === '<' || c === '>' || c === '(' || c === ')') break;
    if (c === '`' || (c === '$' && s[i + 1] === '(')) { dyn = true; i++; continue; }
    if (c === '\\') { if (s[i + 1] === '\n') { i += 2; continue; } text += s[i + 1] ?? ''; i += 2; continue; }
    if (c === "'") { const j = s.indexOf("'", i + 1); const e = j < 0 ? s.length : j; text += s.slice(i + 1, e); i = j < 0 ? s.length : j + 1; continue; }
    if (c === '"') {
      i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && i + 1 < s.length) { text += s[i + 1]; i += 2; continue; }
        if (s[i] === '`' || (s[i] === '$' && s[i + 1] === '(')) dyn = true;
        text += s[i++];
      }
      i++; continue;
    }
    text += c; i++;
  }
  return { text, dyn, next: Math.min(i, s.length) };
}

// Is the list after `||` (text from just past the `||`, up to the end of its line) more than echo / printf / true / `:`?
function workAfterOr(s) {
  let i = 0, words = [], depth = 0, braces = 0, work = false;
  const endCmd = () => {
    let k = 0;
    while (k < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k])) k++;
    if (k < words.length && !SIMPLE_OK.has(words[k])) work = true;
    words = [];
  };
  while (i < s.length && !work) {
    const c = s[i];
    if (WS(c)) { i++; continue; }
    if (c === '\n') break;
    if (c === '\\' && s[i + 1] === '\n') { i += 2; continue; }
    if (c === ';') { endCmd(); if (depth === 0 && braces === 0) return work; i++; continue; }
    if (c === '(') { endCmd(); depth++; i++; continue; }
    if (c === ')') { endCmd(); if (--depth < 0) return work; i++; continue; }
    if (c === '|') { if (s[i + 1] === '|') { endCmd(); i += 2; continue; } return true; } // a pipe after the echo is more work
    if (c === '&' && s[i + 1] === '&') { endCmd(); if (depth === 0 && braces === 0) return work; i += 2; continue; } // && at the list's own level ends the skipped part
    if (c === '&' && s[i + 1] !== '>') { endCmd(); return work; } // backgrounds the list: what follows runs regardless
    if (c === '>' || c === '<' || c === '&') {
      if (words.length && /^[0-9]+$/.test(words[words.length - 1]) && s[i - 1] !== ' ') words.pop(); // 2>... : the fd
      let op = c;
      while ('<>&|-'.includes(s[i + op.length] ?? ' ') && op.length < 4) op += s[i + op.length];
      i += op.length;
      while (WS(s[i])) i++;
      const t = readWord(s, i); i = t.next;
      if (t.dyn) return true;
      const writes = op.includes('>') || op.startsWith('&');
      const harmless = !writes || t.text === '/dev/null' || (op.endsWith('&') && /^([0-9]+|-)$/.test(t.text));
      if (!harmless) return true; // an echo that writes a file is more than an echo
      continue;
    }
    const w = readWord(s, i);
    if (w.next === i) { i++; continue; }
    if (w.dyn) return true;
    i = w.next;
    if (!words.length && w.text === '{') { braces++; continue; } // a group: its commands are part of the list
    if (!words.length && w.text === '}') { braces--; continue; }
    words.push(w.text);
  }
  endCmd();
  return work;
}

/**
 * True when a rewritten empty python call in `orig` is followed by `|| <more than echo, printf, true, :>`. `rewritten` is the
 * text pythonStdinRewrite made from `orig`. Only the `||` straight after the call's own words counts.
 */
export function pythonFallbackWork(orig, rewritten) { return pythonFallbackKind(orig, rewritten) === 'work'; }

/** 'work' (see above), 'echo' (a `||` part that is only echo / printf / true / `:`), or 'none' (no `||` after a rewritten call, or no fit). */
export function pythonFallbackKind(orig, rewritten) {
  try {
    if (typeof orig !== 'string' || typeof rewritten !== 'string' || !orig.includes('||')) return 'none';
    const spots = rewriteSpots(orig, rewritten);
    if (!spots) return 'none';
    let kind = 'none';
    for (const sp of spots) {
      // the call's remaining words (the heredoc redirect, others) up to the first list operator
      let i = sp.end;
      while (i < orig.length) {
        const c = orig[i];
        if (c === '\n' || c === ';') break;
        if (c === '|' || c === '&') {
          if (c === '&' && (orig[i + 1] === '>' || orig[i - 1] === '>' || orig[i - 1] === '<')) { i++; continue; }
          break;
        }
        if (c === '>' || c === '<' || WS(c)) { i++; continue; }
        i = Math.max(readWord(orig, i).next, i + 1);
      }
      if (orig[i] === '|' && orig[i + 1] === '|') { if (workAfterOr(orig.slice(i + 2))) return 'work'; kind = 'echo'; }
    }
    return kind;
  } catch { return 'none'; }
}
