// A text search of one checkout's files, for when the index cannot answer for that folder: no index at all, the folder not indexed, its own copy
// still being built, or a partial copy that found nothing. Without it such a search ended in "no matches" (or in another checkout's hits) and the
// caller took a name that exists for one that does not.
// It asks git and never a shell: every name is one argument after `-e`, so quotes, regex characters and a leading dash are plain text.
// Read-only (nothing is written to the index). Never throws: git missing, failing or out of time gives { ok: false } and the caller keeps its old message.
import { spawnSync } from 'node:child_process';
import { recogniseNames } from './names.mjs';
import { NEXT_STEP } from './search.mjs';

export const FALLBACK_MS = 3000; // the whole text search: the file list and every grep together
const NAMES = 6; // names searched from one query
const LINES = 20; // text lines in one reply, all names together
const PER_NAME = 8; // lines of one name
const PER_FILE = 2; // lines of one file for one name (one busy file must not fill the reply)
const CHARS = 160; // one line
const MAX_GREP = 4 << 20; // bytes of one grep read; the rest is cut. No --max-count: it hid a definition at line 1341 of a long file
const MAX_LIST = 32 << 20; // bytes of the file list read

/** The one line each state puts first. The state names are also what `--json` reports in textSearch.state. */
export const STATE_WHY = {
  'no-index': 'no code index yet (code-index.mjs build)',
  'not-indexed': 'this folder is not indexed',
  building: 'the index of this folder is still being built',
  'not-up-to-date': 'the index of this folder is not up to date',
};

/**
 * Which state of the index cannot answer for this folder ('' when it can). fr: freshen()'s answer (after the wait), result: search()'s.
 * building: the folder has no copy of its own yet and a job for it is on the way (the answer would come from another checkout's copy);
 * not-indexed: no copy and none coming; not-up-to-date: the copy is partial and found nothing (with hits it is still trusted). A qualified name that
 * found only the hits of its last part (result.lastPart) counts as found nothing here: the name may stand in a file not indexed yet.
 */
export function incompleteState(fr, result) {
  if (fr.borrowed) {
    const k = fr.kick;
    const onTheWay = !!k && (k.started === true || k.reason === 'pending' || k.reason === 'paused');
    return onTheWay && !String(fr.wait?.why || '').startsWith('no-view-expected') ? 'building' : 'not-indexed';
  }
  if (!fr.view) return fr.partial ? (result.empty || result.lastPart ? 'not-up-to-date' : '') : 'not-indexed'; // partial and no view: the refresh itself failed, not "not indexed"
  return fr.partial && (result.empty || result.lastPart) ? 'not-up-to-date' : ''; // a last-part answer (search.mjs lastPartOf) is a guess, not a hit
}

/** True when this kind of search can fall back to text: a name search over this folder, not a transcript, memory or file listing, not a later page. */
export function canFallBack({ kind, scope, cursor, query }) {
  return !!String(query || '').trim() && !cursor && (!scope || scope === 'here') && (!kind || ['any', 'def', 'refs', 'text'].includes(kind));
}

/** `path` (as --path gives it) relative to the checkout `root`, '' for the whole checkout, null when it lies outside it (no way to limit the search to it). */
export function pathInside(root, path) {
  let p = String(path || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!p || p === '.') return ''; // '.' is the whole checkout, as the indexed search reads it
  if (/^~([\\/]|$)/.test(p)) return null; // a home-relative path is not a way to limit this search: keep the old "no index" answer, not a false "absent"
  const r = String(root).replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^([A-Za-z]:)?\//.test(p)) {
    if (p.toLowerCase() !== r.toLowerCase() && !p.toLowerCase().startsWith(`${r.toLowerCase()}/`)) return null;
    p = p.slice(r.length).replace(/^\//, '');
  }
  return p.split('/').includes('..') ? null : p;
}

// One name as the part of a file name that identifies it: `-`, `_`, `.` and case ignored, a leading number (a migration's) ignored.
const key = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '').replace(/^\d+/, '');
const isTest = (p) => /(^|[/.])(tests?|spec|__tests__)[/.]/i.test(p);
const isDoc = (p) => /\.(md|txt|json|ya?ml)$/i.test(p);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const shellQuote = (s) => `'${s.replace(/'/g, `'\\''`)}'`; // for the command we suggest, which the reader may paste into a shell

/** A line of `git grep -n` (path:line:text) as { path, line, text }, or null. */
function parseLine(l) {
  const m = /^(.*?):(\d+):(.*)$/.exec(l);
  return m ? { path: m[1], line: Number(m[2]), text: m[3].trim().slice(0, CHARS) } : null;
}

/** The text line that declares `name` (a keyword, then the name) matches this: declaring lines are listed first. */
function declaration(name) {
  return new RegExp(`\\b(?:function|class|const|let|var|type|interface|enum|struct|def|fn|define|namespace|table|view|procedure|trigger|index|policy)\\s+(?:if\\s+not\\s+exists\\s+)?(?:\\w+\\.)?"?${escapeRe(name)}(?![\\w$])`, 'i');
}

/** The names to look for in `query`: one word is itself; several words give the names in them (names.mjs), or the whole phrase when none shows. */
function namesIn(query, out = {}) {
  const q = String(query).trim();
  const words = q.split(/\s+/).filter(Boolean);
  const found = words.length > 1 ? recogniseNames(q).names.map((n) => n.text) : words;
  if (words.length > 1 && !found.length) out.sentence = true;
  return [...new Set(found.length ? found : [q])].slice(0, NAMES);
}

/** Files of `files` named like `name`: the same path ending, or the same name with `-`, `_`, case and a leading number ignored. Not test files first. */
function filesNamed(files, name) {
  const k = key(name);
  const lower = String(name).toLowerCase().replace(/\\/g, '/');
  const hit = (f) => {
    if (lower.includes('/')) return f.toLowerCase() === lower || f.toLowerCase().endsWith(`/${lower}`);
    const base = f.slice(f.lastIndexOf('/') + 1);
    return base === name || (!!k && key(base.replace(/\..*$/, '')) === k);
  };
  const named = files.filter(hit);
  return [...named.filter((f) => !isTest(f)), ...named.filter(isTest)].slice(0, 2);
}

/**
 * Search `root` for `query`.
 * opts: { path (relative, '' = all), limitMs, git (the command and its leading arguments, default ['git'], for tests) }.
 * ok: { ok: true, names, notFound: [name], hits: [{ type: 'file' | 'text', path, line?, text?, declares? }], more: [{ name, count }], cut, ms, lines }
 * (lines: the reply, ready to print); `notFound` names are in none of the folder's files, so an empty answer is true.
 * not ok: { ok: false, why }. A search that ran out of time or output says so (cut) and never reports a name as absent that it did not finish.
 */
export function textFallback(query, root, { path = '', limitMs = FALLBACK_MS, git = ['git'] } = {}) {
  const t0 = Date.now();
  const left = () => limitMs - (Date.now() - t0);
  const shape = {};
  const names = namesIn(query, shape);
  const failed = (why) => ({ ok: false, why, names, ms: Date.now() - t0 });
  const run = (args, maxBuffer) => spawnSync(git[0], [...git.slice(1), '-C', root, '-c', 'core.quotepath=false', ...args], {
    encoding: 'utf8', windowsHide: true, timeout: Math.max(1, left()), maxBuffer, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  // --path limits both git calls: a case-insensitive prefix, like the index's own path filter (glob characters in it are escaped).
  const spec = path ? ['--', `:(icase)${path.replace(/[\\*?[]/g, '\\$&')}*`] : [];
  if (left() <= 0) return failed('out of time');
  const ls = run(['ls-files', '-co', '--exclude-standard', ...spec], MAX_LIST);
  if (ls.error || ls.status !== 0) return failed(ls.error?.code || `git ls-files exited ${ls.status}`);
  const files = [...new Set(ls.stdout.split('\n').filter(Boolean))];
  const hits = []; const more = []; const notFound = []; let cut = false;
  const per = Math.max(3, Math.min(PER_NAME, Math.floor(LINES / names.length)));
  for (const name of names) {
    if (left() <= 0) { cut = true; break; }
    const g = run(['grep', '-n', '-I', '-F', '--untracked', '-e', name, ...spec], MAX_GREP);
    if (g.status > 1) return failed(`git grep exited ${g.status}`); // 0 = lines, 1 = none, more = a real failure
    if (g.error) cut = true; // time or size ran out: what came before is real, but nothing below may claim "not found"
    let raw = (g.stdout || '').split('\n').filter(Boolean);
    if (g.error) raw = raw.slice(0, -1); // the last line may be cut in half
    const lines = raw.map(parseLine).filter(Boolean);
    const named = filesNamed(files, name);
    if (!lines.length && !named.length) { if (!g.error) notFound.push(name); continue; }
    const decl = declaration(name);
    const rank = (h) => (decl.test(h.text) ? 0 : isDoc(h.path) ? 3 : isTest(h.path) ? 2 : 1);
    const perFile = new Map();
    const ranked = lines.map((h, i) => ({ h, i, r: rank(h) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.h)
      .filter((h) => { const n = (perFile.get(h.path) || 0) + 1; perFile.set(h.path, n); return n <= PER_FILE; });
    const declared = ranked.filter((h) => decl.test(h.text)).map((h) => ({ type: 'text', ...h, declares: true }));
    const plain = ranked.filter((h) => !decl.test(h.text)).map((h) => ({ type: 'text', ...h }));
    // declaring lines, then the file named like the query, then the other lines
    const shown = [...declared.slice(0, per), ...named.map((p) => ({ type: 'file', path: p })), ...declared.slice(per), ...plain].slice(0, per);
    hits.push(...shown);
    if (lines.length > shown.filter((h) => h.type === 'text').length) more.push({ name, count: lines.length - shown.filter((h) => h.type === 'text').length, more: !!g.error });
  }
  const out = hits.slice(0, LINES);
  const reply = out.map((h) => (h.type === 'file' ? `file ${h.path}` : `text ${h.path}:${h.line} ${h.text}`));
  for (const m of more) reply.push(`  (${m.count}${m.more ? '+' : ''} more line${m.count === 1 && !m.more ? '' : 's'} of ${m.name}: git grep -n -F -e ${shellQuote(m.name)})`);
  if (shape.sentence && notFound.length) reply.push(`no text matches the sentence; next: ${NEXT_STEP}`);
  else if (notFound.length) reply.push(`not in this folder's files: ${notFound.join(', ')}`);
  if (cut) reply.push(`text search stopped at its limit (${limitMs} ms or ${MAX_GREP >> 20} MB), so the answer above may be incomplete`);
  return { ok: true, names, sentence: !!shape.sentence, notFound, hits: out, more, cut, ms: Date.now() - t0, lines: reply };
}

/** The reply text for a state and a successful text search: one `index:` line saying why, the lines, and the usual ending. */
export function fallbackReply(state, tf, { langIgnored = false } = {}) {
  return [`index: ${STATE_WHY[state]}; this is a text search of its files instead${langIgnored ? ' (--lang is not applied)' : ''}`, ...tf.lines, 'has_more: no'].join('\n');
}

/** What `--json` adds to the answer: the state and the text search, in a field of its own (the other fields stay as search() made them). */
export function fallbackJson(state, tf) {
  return { state, note: STATE_WHY[state], names: tf.names, hits: tf.hits, notFound: tf.notFound, cut: tf.cut, ms: tf.ms };
}
