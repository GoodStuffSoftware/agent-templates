// Names inside a sentence (code index search, 0.36.21). Pure functions, no I/O.
//
// A search with several words requires every word to match. When that finds nothing, search() looks for the NAMES in the words
// instead. A name is recognised by its SHAPE, with no list of phrases:
//   path        a token with / or \          src/lib/foo.mjs, lib/foo
//   dotted      segments joined by dots      foo.test.ts, Foo.bar (a file name and a qualified name look alike: both are searched)
//   qualified   :: or # between identifiers  Foo::bar, Foo#bar
//   snake       an underscore inside         get_user_name, MAX_LIMIT, _private
//   kebab       a hyphen between words       code-index, grep-compat
//   camel       a lower case letter followed by a capital: parseFooBar, FooBar, iPhone
// Everything else is a PLAIN word: English words, a single lowercase word, a capitalised word, an ALL CAPS word, a word with digits.
// A plain word is never a name by itself. search() uses plain words only when the sentence holds no name of the shapes above, only
// as the exact name of an indexed definition, and only when the word is not a common English or code-talk word (PLAIN_STOP).

const PLAIN_STOP = new Set((
  'a an the this that these those it its is are was were be been being am do does did done doing has have had having can could will would shall should may might must ' +
  'of in on at to from by for with without about into over under between through during before after above below up down out off as and or but if then else when ' +
  'where which who whom whose why how what whether not no nor so than too very just also only any all each every some such there here ' +
  'find show get give list tell look use used using make made call calls called work works happen happens define defined defines implement implemented implements ' +
  'located live lives exist exists need want please explain describe see check mean means ' +
  'me my we our you your i they them their he she him her one two other another more most many much same new old ' +
  'function functions method methods class classes file files code name names variable variables type types module modules ' +
  'where\'s what\'s how\'s it\'s that\'s').split(/\s+/));

export const MAX_NAMES = 8;
export const MAX_PLAIN = 5;

const TRIM_LEAD = /^[`'"([{<]+/;
const TRIM_TAIL = /[`'")\]}>,;:!?]+$/;

function clean(raw) {
  let t = String(raw);
  for (let i = 0; i < 6; i++) {
    const before = t;
    t = t.replace(TRIM_LEAD, '').replace(/\(\)[`'")\]}>,;:!?.]*$/, '').replace(TRIM_TAIL, '').replace(/\.+$/, ''); // a call written name(), a sentence-ending dot
    if (t === before) break;
  }
  return t.replace(/'s$/, '');
}

/** Shape of one cleaned token: 'path' | 'dotted' | 'qualified' | 'snake' | 'kebab' | 'camel' | 'plain' | null (not a name or word). */
export function shapeOf(t) {
  if (!t || t.startsWith('-')) return null; // a command-line flag
  if (/^[/\\]|[/\\]/.test(t)) return /[A-Za-z]/.test(t) && t.length >= 3 ? 'path' : null;
  if (/^[A-Za-z_$][\w$-]*(\.[\w$-]+)+$/.test(t)) {
    const segs = t.split('.');
    if (segs.every((s) => s.length <= 1)) return null; // e.g., i.e
    if (!/[A-Za-z]/.test(segs[segs.length - 1])) return null; // v1.2.3, 3.14
    return 'dotted';
  }
  if (/^[A-Za-z_$][\w$]*(?:(?:::|#)[A-Za-z_$][\w$]*)+$/.test(t)) return 'qualified';
  if (!/^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(t)) return null;
  if (t.length >= 3 && /[A-Za-z]/.test(t) && t.includes('_') && /[A-Za-z0-9]/.test(t.replace(/_/g, ''))) return 'snake';
  if (/^[A-Za-z0-9]+(-[A-Za-z0-9]+)+$/.test(t) && t.split('-').every((s) => s.length >= 2)) return 'kebab';
  if (/[a-z][A-Z]/.test(t)) return 'camel';
  return t.length >= 3 ? 'plain' : null;
}

/**
 * recogniseNames(query) -> { names: [{text, shape}], plain: [word] }
 * names: shaped names in order of appearance (deduplicated, at most MAX_NAMES); plain: candidate plain words (see header), at most 12.
 */
export function recogniseNames(query) {
  const toks = String(query).split(/\s+/).map(clean).filter(Boolean);
  const names = [];
  const plain = [];
  const seen = new Set();
  toks.forEach((raw, i) => {
    const shape = shapeOf(raw);
    if (!shape) return;
    if (shape === 'plain') {
      const low = raw.toLowerCase();
      if (PLAIN_STOP.has(low) || seen.has('p:' + raw)) return;
      seen.add('p:' + raw);
      // a capitalised word opening the sentence is just a capital
      if (i === 0 && /^[A-Z][a-z]*$/.test(raw)) return;
      if (plain.length < 12) plain.push(raw);
      return;
    }
    // prose written as a path (and/or, he/she): every segment a stop word, so not a name
    if (shape === 'path' && raw.split(/[/\\]/).filter(Boolean).every((p) => PLAIN_STOP.has(p.toLowerCase()))) return;
    const text = shape === 'path' ? raw.replace(/\\/g, '/').replace(/^\.\//, '') : raw;
    if (seen.has('n:' + text)) return;
    seen.add('n:' + text);
    if (names.length < MAX_NAMES) names.push({ text, shape });
  });
  return { names, plain };
}

/** True when `path` is the file the name points at: same path, a path ending with it, or the same file name with or without its extension. */
export function isExactFileName(path, name) {
  const p = String(path).replace(/\\/g, '/').toLowerCase();
  const n = String(name).replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase().replace(/\/+$/, '');
  if (!n) return false;
  const stripExt = (s) => s.replace(/\.[a-z0-9]+$/, '');
  if (p === n || p.endsWith('/' + n)) return true;
  const withoutExt = (x) => stripExt(x);
  if (n.includes('/')) return withoutExt(p) === withoutExt(n) || withoutExt(p).endsWith('/' + withoutExt(n));
  const base = p.slice(p.lastIndexOf('/') + 1);
  return base === n || withoutExt(base) === n;
}
