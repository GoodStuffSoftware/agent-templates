// Code index parser (ADR 0011, L6): symbols and references for ONE source file via web-tree-sitter and each grammar's
// tags.scm (or an override in config/code-index-queries/). Output field names are the code.db column names (plan 1.3) of
// the rows the indexer writes; no ids here, the indexer interns names and assigns symbol_id / content_id.
//
// parseFile(text, { language | ext | path, dir, cfg, maxBytes, timeoutMs }) -> Promise<Result>, never throws:
//   { ok, language, parse, parser, reason?, truncated?, idents, symbols, refs }
//   parse    'ok' | 'idents-only' | 'error'   (the content.parse column; indexer stores it as is)
//   parser   content.parser column: 'web-tree-sitter@V+tree-sitter-X@V+qN' for 'ok', null otherwise
//   idents   unique identifiers of the text (tokens.mjs extractIdentifiers) for content_fts, always present
//   symbols  [{ ord, parent_ord|null, name, qual, kind, sig, sig_hash, body_hash, start_line, end_line }]  (lines 1-based)
//   refs     [{ line, name, kind: 'call'|'ref'|'import', in_ord|null }]   (in_ord = ord of the innermost enclosing symbol)
// A missing runtime or grammar, a size or time overrun or a parse failure gives parse 'idents-only' (or 'error') plus a
// reason, with symbols and refs empty. The reason says whose fault it is (indexer.mjs failureCause): 'size' and a parse error are the file's,
// 'timeout' is the clock's, and 'runtime-missing', 'runtime-load: ...', 'grammar-missing', 'grammar-load: ...' are the machine's. Parser, runtime and compiled queries are reused across files per grammars dir.
import { readFileSync } from 'node:fs';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installedGrammar, installedRuntime, languageForExtension, loadPins, QUERY_REV, queryRevOf, pluginVersion } from './grammars.mjs';
import { extractIdentifiers } from './tokens.mjs';
import { hash8 } from './anchors.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const QUERIES_DIR = join(HERE, '..', '..', '..', 'config', 'code-index-queries');
/** Bump when an override query or the extraction rules change: it is part of content.parser. */
export { QUERY_REV }; // the number lives in grammars.mjs with the per-language ones
export const MAX_PARSE_BYTES = 512 * 1024;   // above this a file is indexed identifiers-only
export const PARSE_TIMEOUT_MS = 2000;        // parse + query time cap per file
export const MAX_SYMBOLS = 4000;
export const MAX_REFS = 20000;
export const MAX_IDENTS = 20000;
export const SIG_MAX = 200;

const states = new Map(); // key (grammars dir) -> { runtime, parser, langs: Map }

export function resetParsers() {
  for (const s of states.values()) {
    try { s.parser && s.parser.delete(); } catch { /* best effort */ }
  }
  states.clear();
}

export function identifiersOnly(text, reason, language = null, parse = 'idents-only') {
  let idents = [];
  try { idents = [...new Set(extractIdentifiers(text))].slice(0, MAX_IDENTS); } catch { /* keep empty */ }
  return { ok: false, language, parse, parser: null, reason, idents, symbols: [], refs: [] };
}

function readQuery(file) {
  try { return readFileSync(file, 'utf8'); } catch { return null; }
}

// Base query text: our override (<lang>.scm; tsx uses typescript.scm) else the grammar's own tags.scm.
function baseQuerySource(language, grammar, qdir) {
  const own = readQuery(join(qdir, `${language}.scm`)) ?? (language === 'tsx' ? readQuery(join(qdir, 'typescript.scm')) : null);
  if (own != null) return own;
  return grammar.tags ? readQuery(grammar.tags) : null;
}

async function loadRuntime(key, dir, cfg) {
  const have = states.get(key);
  if (have) return have;
  const rt = installedRuntime({ cfg, dir });
  if (!rt) return null; // not installed: not cached, it may appear later
  const mod = await import(rt.entryUrl);
  const { Parser, Language, Query } = mod;
  await Parser.init({ locateFile: () => rt.wasm });
  const st = { runtime: { Parser, Language, Query, version: rt.version }, parser: new Parser(), langs: new Map(), cfg };
  states.set(key, st);
  return st;
}

async function loadLanguage(st, language, grammarId, dir, cfg, qdir = QUERIES_DIR) {
  const cached = st.langs.get(language);
  if (cached) return cached;
  const g = installedGrammar(grammarId, { cfg, dir });
  if (!g || !g.wasm[language]) return null; // not installed: not cached
  const { Language, Query } = st.runtime;
  let entry;
  try {
    const lang = await Language.load(g.wasm[language]);
    const base = baseQuerySource(language, g, qdir);
    if (base == null) throw new Error('no tags query');
    const queries = [new Query(lang, base)];
    const extra = readQuery(join(qdir, `${language}.extra.scm`));
    // A broken extra never loses the base. But rows it parsed must not claim the current revision: their name ends `+qN!<plugin version>`
    // instead of `+qN`, so the refill reads them once more under the next plugin version (a fixed query or a new grammar ships with one),
    // and not before (indexer.mjs isStaleRow), so a query that stays broken is never read in a loop.
    let extraBroken = false;
    if (extra) { try { queries.push(new Query(lang, extra)); } catch { extraBroken = true; } }
    entry = { lang, queries, parser: `web-tree-sitter@${st.runtime.version}+${cfg.grammars[grammarId].package}@${cfg.grammars[grammarId].version}+q${queryRevOf(language)}${extraBroken ? `!${pluginVersion()}` : ''}` };
  } catch (e) {
    entry = { error: String((e && e.message) || e).slice(0, 160) };
  }
  st.langs.set(language, entry);
  return entry;
}

function normSig(text) {
  return text.replace(/\s+/g, ' ').replace(/\s*[{:]\s*$/, '').trim().slice(0, SIG_MAX);
}

function signature(node) {
  const body = node.childForFieldName ? node.childForFieldName('body') : null;
  const full = node.text;
  let cut = full.length;
  if (body && body.startIndex >= node.startIndex) cut = Math.min(cut, body.startIndex - node.startIndex);
  else { const nl = full.indexOf('\n'); if (nl >= 0) cut = nl; }
  return normSig(full.slice(0, cut));
}

const CONTAINER_KINDS = new Set(['class', 'interface', 'struct', 'type', 'module', 'enum', 'implementation']);

function refKind(cap) {
  if (cap === 'reference.call' || cap === 'reference.send') return 'call';
  if (cap === 'reference.import') return 'import';
  return 'ref';
}

function cleanName(name, kind) {
  return kind === 'import' ? name.replace(/^["'<`]+|["'>`]+$/g, '').trim() : name;
}

// C and C++ grammars tag the function_declarator (the signature line), not the function: a definition's range, and so the "enclosing symbol"
// of every call in its body, would stop at the closing parenthesis. Widen to the function_definition when the declarator is its own.
const DECLARATOR_WRAPPERS = new Set(['pointer_declarator', 'reference_declarator', 'parenthesized_declarator', 'attributed_declarator']);
function definitionNode(node) {
  if (node.type !== 'function_declarator') return node;
  let up = node.parent;
  while (up && DECLARATOR_WRAPPERS.has(up.type)) up = up.parent;
  return up && up.type === 'function_definition' ? up : node;
}

function extract(queries, root, deadline) {
  const cancel = () => Date.now() > deadline;
  const defs = new Map(); // dedupe key -> def
  const refs = [];
  const refSeen = new Set();
  for (const q of queries) {
    const matches = q.matches(root, { progressCallback: cancel });
    for (const m of matches) {
      let nameNode = null, defNode = null, defKind = null, refNode = null, rkind = null;
      for (const c of m.captures) {
        if (c.name === 'name') nameNode = c.node;
        else if (c.name.startsWith('definition.')) { defNode = definitionNode(c.node); defKind = c.name.slice(11); }
        else if (c.name.startsWith('reference.')) { refNode = c.node; rkind = refKind(c.name); }
      }
      if (!nameNode) continue;
      if (defNode) {
        const key = `${defNode.startIndex}:${defNode.endIndex}:${nameNode.text}`;
        if (!defs.has(key)) defs.set(key, { name: nameNode.text, kind: defKind, node: defNode });
      } else if (refNode) {
        const name = cleanName(nameNode.text, rkind);
        if (!name) continue;
        const line = nameNode.startPosition.row + 1;
        const key = `${line}\0${name}\0${rkind}`;
        if (refSeen.has(key)) continue;
        refSeen.add(key);
        refs.push({ line, name, kind: rkind, at: nameNode.startIndex });
      }
    }
  }
  let truncated = false;
  let list = [...defs.values()].sort((a, b) => a.node.startIndex - b.node.startIndex || b.node.endIndex - a.node.endIndex);
  if (list.length > MAX_SYMBOLS) { list = list.slice(0, MAX_SYMBOLS); truncated = true; }
  const stack = [];
  const symbols = [];
  list.forEach((d, ord) => {
    const s = d.node.startIndex, e = d.node.endIndex;
    while (stack.length && !(s >= stack.at(-1).s && e <= stack.at(-1).e)) stack.pop();
    const parent = stack.at(-1) || null;
    let kind = d.kind;
    if (kind === 'function' && parent && CONTAINER_KINDS.has(parent.kind)) kind = 'method';
    const sig = signature(d.node);
    const sym = {
      ord, parent_ord: parent ? parent.ord : null, name: d.name, qual: parent ? `${parent.qual}.${d.name}` : d.name, kind,
      sig, sig_hash: hash8(sig), body_hash: hash8(d.node.text),
      start_line: d.node.startPosition.row + 1, end_line: d.node.endPosition.row + 1,
    };
    symbols.push(sym);
    stack.push({ s, e, ord, kind, qual: sym.qual });
  });
  // Enclosing symbol per reference: sweep both lists in source order with a stack of open symbols.
  const ends = list.map((d) => [d.node.startIndex, d.node.endIndex]);
  refs.sort((a, b) => a.at - b.at);
  const open = [];
  let di = 0;
  const outRefs = [];
  for (const r of refs) {
    while (di < ends.length && ends[di][0] <= r.at) { open.push(di); di++; }
    while (open.length && ends[open.at(-1)][1] <= r.at) open.pop();
    // pop any non-innermost closed entries lazily: containment is nested, so the top is the innermost open symbol
    outRefs.push({ line: r.line, name: r.name, kind: r.kind, in_ord: open.length ? open.at(-1) : null });
  }
  if (outRefs.length > MAX_REFS) { outRefs.length = MAX_REFS; truncated = true; }
  outRefs.sort((a, b) => a.line - b.line || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { symbols, refs: outRefs, truncated };
}

// .vue: the script blocks are parsed as one JavaScript or TypeScript file in which everything else is blanked out (newlines kept), so every
// line number is the real file's. A block ends at the first `</script>`, as in a browser, even inside a string or comment.
const SCRIPT_BLOCK = /<script\b((?:"[^"]*"|'[^']*'|[^>"'])*)(?<!\/)>([\s\S]*?)(<\/script\s*>)/gi;
const blank = (s) => s.replace(/[^\r\n]/g, ' ');
export function vueScript(text) {
  let masked = '', last = 0, lang = 'javascript';
  for (const m of text.matchAll(SCRIPT_BLOCK)) {
    const at = m.index + m[0].length - m[2].length - m[3].length;
    masked += blank(text.slice(last, at)) + m[2];
    last = at + m[2].length;
    const l = /\blang\s*=\s*["']?(tsx|ts)\b/i.exec(m[1]);
    if (l) lang = l[1].toLowerCase() === 'tsx' || lang === 'tsx' ? 'tsx' : 'typescript';
  }
  return { lang, text: masked + blank(text.slice(last)) };
}

export async function parseFile(text, opts = {}) {
  text = typeof text === 'string' ? text : String(text ?? '');
  let language = null;
  try {
    const cfg = opts.cfg || loadPins();
    const spec = opts.language === 'vue' ? { language: 'vue', grammar: 'javascript' } : opts.language
      ? Object.entries(cfg.grammars).flatMap(([gid, g]) => Object.keys(g.languages).map((l) => ({ language: l, grammar: gid }))).find((x) => x.language === opts.language)
      : languageForExtension(opts.ext ?? (opts.path ? extname(opts.path) : ''), cfg);
    if (!spec) return identifiersOnly(text, 'unsupported-language');
    language = spec.language;
    const maxBytes = opts.maxBytes ?? MAX_PARSE_BYTES;
    if (Buffer.byteLength(text, 'utf8') > maxBytes) return identifiersOnly(text, 'size', language);
    const key = (opts.dir || '') + (opts.queriesDir ? `|${opts.queriesDir}` : ''); // queriesDir: tests only (a copy of the query files)
    let st;
    try { st = await loadRuntime(key, opts.dir, cfg); } catch (e) { return identifiersOnly(text, `runtime-load: ${String((e && e.message) || e).slice(0, 140)}`, language, 'error'); }
    if (!st) return identifiersOnly(text, 'runtime-missing', language);
    let parseLang = language, parseText = text, grammarId = spec.grammar;
    if (language === 'vue') {
      const v = vueScript(text);
      parseLang = v.lang; parseText = v.text; grammarId = parseLang === 'javascript' ? 'javascript' : 'typescript';
    }
    const entry = await loadLanguage(st, parseLang, grammarId, opts.dir, cfg, opts.queriesDir || QUERIES_DIR);
    if (!entry) return identifiersOnly(text, 'grammar-missing', language);
    if (entry.error) return identifiersOnly(text, `grammar-load: ${entry.error}`, language);
    const deadline = Date.now() + (opts.timeoutMs ?? PARSE_TIMEOUT_MS);
    const cancel = () => Date.now() > deadline;
    try { st.parser.setLanguage(entry.lang); } catch (e) { return identifiersOnly(text, `grammar-load: ${String((e && e.message) || e).slice(0, 140)}`, language, 'error'); }
    const tree = st.parser.parse(parseText, null, { progressCallback: cancel });
    if (!tree) { st.parser.reset(); return identifiersOnly(text, 'timeout', language); }
    try {
      const out = extract(entry.queries, tree.rootNode, deadline);
      if (Date.now() > deadline) return identifiersOnly(text, 'timeout', language);
      const idents = [...new Set(extractIdentifiers(text))].slice(0, MAX_IDENTS);
      const res = { ok: true, language, parse: 'ok', parser: entry.parser, idents, symbols: out.symbols, refs: out.refs };
      if (out.truncated) res.truncated = true;
      return res;
    } finally {
      tree.delete();
    }
  } catch (e) {
    try { const s = states.get(opts.dir || ''); if (s) s.parser.reset(); } catch { /* ignore */ }
    return identifiersOnly(text, String((e && e.message) || e).slice(0, 160), language, 'error');
  }
}
