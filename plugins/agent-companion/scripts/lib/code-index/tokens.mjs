// Identifier tokenizer and regex -> required-token planner (ADR 0011).
//
// Every identifier yields its lowercased whole form with separators removed
// (getUserName, get_user_name -> getusername) plus its parts (get user name).
// camelCase, PascalCase, snake, kebab and digit boundaries split; acronyms stay
// together (HTTPServer -> http server). Pure functions, no I/O.
//
// Contract other legs import:
//   splitIdentifier(id)            -> lowercased parts
//   identifierTokens(id)           -> [whole, ...parts] (deduped)
//   extractIdentifiers(text)       -> identifiers found in free text/code
//   tokenBag(text)                 -> deduped token array for a text (content_fts.idents)
//   tokenString(text)              -> tokenBag joined by spaces
//   symbolFtsText(name)            -> the same tokens as one string for symbol_fts columns
//   queryTokens(word)              -> tokens a stored identifier must carry to match `word`
//   ftsMatchQuery(word)            -> FTS5 MATCH expression for one search word
//   regexRequiredTokens(pattern, opts) -> query plan or null (see below)

const BOUNDARY = /(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])|(?<=[A-Za-z])(?=[0-9])|(?<=[0-9])(?=[A-Za-z])/;

export function splitIdentifier(id) {
  const out = [];
  for (const chunk of String(id).split(/[^A-Za-z0-9]+/)) {
    if (!chunk) continue;
    for (const p of chunk.split(BOUNDARY)) if (p) out.push(p.toLowerCase());
  }
  return out;
}

export function identifierTokens(id) {
  const parts = splitIdentifier(id);
  if (!parts.length) return [];
  const whole = parts.join('');
  const set = new Set([whole]);
  for (const p of parts) set.add(p);
  return [...set];
}

// Identifier, optionally kebab-joined (foo-bar). A kebab run also yields its
// pieces through splitIdentifier, so `a-b` costs nothing extra.
const IDENT_RE = /[A-Za-z_$][A-Za-z0-9_$]*(?:-[A-Za-z0-9_$]+)*/g;

export function extractIdentifiers(text) {
  return String(text).match(IDENT_RE) || [];
}

// Every maximal [A-Za-z0-9_]+ run of the text, as grep -w and \b see it. regexRequiredTokens asks for the whole form of such a
// run, so the bag holds it even where IDENT_RE joins runs (x-getUser, getUser$x, data-userId) or does not start one (404, 2fa).
const WORD_RUN_RE = /[A-Za-z0-9_]+/g;

export function tokenBag(text) {
  const s = String(text);
  const set = new Set();
  for (const id of extractIdentifiers(s)) for (const t of identifierTokens(id)) set.add(t);
  for (const run of s.match(WORD_RUN_RE) || []) {
    const whole = splitIdentifier(run).join('');
    if (whole) set.add(whole);
  }
  return [...set];
}

export function tokenString(text) {
  return tokenBag(text).join(' ');
}

/** Tokens for a symbol_fts column: whole form first, then parts, positions kept (no dedupe across words). */
export function symbolFtsText(name) {
  const out = [];
  for (const id of extractIdentifiers(name)) {
    const parts = splitIdentifier(id);
    if (!parts.length) continue;
    out.push(parts.join(''));
    if (parts.length > 1) out.push(...parts);
  }
  return out.join(' ');
}

/** A stored identifier matches `word` when it carries the word's whole token. */
export function queryTokens(word) {
  const parts = splitIdentifier(word);
  return parts.length ? [parts.join('')] : [];
}

/** FTS5 MATCH for one word: whole form OR the phrase of its parts. Safe to bind (quotes escaped). */
export function ftsMatchQuery(word) {
  const parts = splitIdentifier(word);
  if (!parts.length) return '';
  const whole = parts.join('');
  const q = (s) => '"' + s.replace(/"/g, '""') + '"';
  if (parts.length === 1) return q(whole);
  return `${q(whole)} OR ${q(parts.join(' '))}`;
}

// ---- regex -> required tokens ---------------------------------------------

function unescapeLiteral(s) {
  // Only escapes of punctuation are literal; \w \d \s \b etc. mean the pattern is not a plain literal.
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') {
      const n = s[i + 1];
      if (n === undefined || /[A-Za-z0-9]/.test(n)) return null;
      out += n; i++;
    } else if ('.*+?()[]{}^$|'.indexOf(c) >= 0) {
      return null;
    } else out += c;
  }
  return out;
}

function planLiteral(body, bounded) {
  // body: pattern with outer \b / ^ / $ stripped; bounded: {left, right}
  const lit = unescapeLiteral(body);
  if (lit === null || !/[A-Za-z0-9_]/.test(lit)) return null;
  const segs = [];
  const re = /[A-Za-z0-9_]+/g;
  let m;
  while ((m = re.exec(lit))) segs.push({ text: m[0], start: m.index, end: m.index + m[0].length });
  if (!segs.length) return null;
  const tokens = [];
  let dropped = false;
  segs.forEach((s, i) => {
    const leftEdge = s.start === 0;
    const rightEdge = s.end === lit.length;
    const ok = (!leftEdge || bounded.left) && (!rightEdge || bounded.right);
    if (!ok) { dropped = true; return; }
    const parts = splitIdentifier(s.text);
    if (!parts.length) { dropped = true; return; }
    tokens.push(parts.join(''));
  });
  if (!tokens.length) return null;
  return { tokens: [...new Set(tokens)], exact: !dropped };
}

/**
 * Plan for a grep-style pattern, or null when it does not decompose into whole
 * identifier tokens (the caller then runs the original command).
 *   { mode: 'all'|'any', tokens: [lowercase whole tokens], exact: bool }
 * mode 'all': a candidate file must contain every token. mode 'any': a top-level
 * alternation of plain identifiers; any one suffices. exact=false means some
 * unbounded edge segment was left out (a substring match), so the token set is
 * a necessary but weaker filter; the caller verifies lines with the real regex.
 * opts: {fixed: grep -F, word: grep -w}. Case flags do not matter (tokens are lowercase).
 */
export function regexRequiredTokens(pattern, opts = {}) {
  let p = String(pattern ?? '');
  if (!p || p.length > 200) return null;
  if (opts.fixed) {
    const esc = p.replace(/[.*+?()[\]{}^$|\\]/g, '\\$&');
    const plan = planLiteral(esc, { left: !!opts.word, right: !!opts.word });
    return plan ? { mode: 'all', tokens: plan.tokens, exact: plan.exact } : null;
  }
  // Top-level alternation of simple parts.
  if (p.includes('|')) {
    // groups/classes with alternation are out of scope
    if (/[()[\]{}]/.test(p.replace(/\\./g, ''))) return null;
    if (p.includes('\\|')) return null;
    const branches = p.split('|');
    const tokens = [];
    let exact = true;
    for (const b of branches) {
      const plan = regexRequiredTokens(b, { word: opts.word });
      if (!plan || plan.mode !== 'all' || plan.tokens.length !== 1) return null;
      if (!plan.exact) exact = false;
      tokens.push(plan.tokens[0]);
    }
    return { mode: 'any', tokens: [...new Set(tokens)], exact };
  }
  let left = !!opts.word, right = !!opts.word;
  if (p.startsWith('\\b')) { left = true; p = p.slice(2); }
  else if (p.startsWith('\\<')) { left = true; p = p.slice(2); }
  else if (p.startsWith('^')) { left = true; p = p.slice(1); }
  if (p.endsWith('\\b') && !p.endsWith('\\\\b')) { right = true; p = p.slice(0, -2); }
  else if (p.endsWith('\\>')) { right = true; p = p.slice(0, -2); }
  else if (p.endsWith('$') && !p.endsWith('\\$')) { right = true; p = p.slice(0, -1); }
  const plan = planLiteral(p, { left, right });
  return plan ? { mode: 'all', tokens: plan.tokens, exact: plan.exact } : null;
}
